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
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import {
  AddWorkspaceDialog,
  type AddWorkspaceRemoteWorkerTarget,
} from './AddWorkspaceDialog';
import {
  PersonalWorkerWorkspaceBadge,
  RemoteWorkerFolderIcon,
  WorkspaceExecutionPill,
} from '../managed/compute-nodes/PersonalWorkerWorkspaceBadge';
import {
  RemoteWorkerGatewayHint,
  WorkspaceExecutionTargetSection,
} from '../managed/compute-nodes/WorkspaceExecutionTargetSection';
import {
  makeWorkerNode,
  setInputValue,
} from '../managed/compute-nodes/personal-worker-test-fixtures';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function hasCheckIcon(element: Element | null): boolean {
  return Boolean(element?.querySelector('svg[class*="lucide-check"]'));
}

describe('AddWorkspaceDialog unified Local vs Remote Worker target', () => {
  let host: HTMLDivElement;
  let portal: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    portal = document.createElement('div');
    document.body.appendChild(host);
    document.body.appendChild(portal);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    portal.remove();
  });

  function renderDialog(options: {
    remoteWorkerTarget?: AddWorkspaceRemoteWorkerTarget;
    onAdd?: (
      cwd: string,
      persist: boolean,
      displayName?: string,
    ) => Promise<void>;
    onClose?: () => void;
    language?: WebShellLanguage;
  }) {
    const onAdd = options.onAdd ?? vi.fn(async () => undefined);
    const onClose = options.onClose ?? vi.fn();
    act(() => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language={options.language ?? 'en'}>
            <AddWorkspaceDialog
              onClose={onClose}
              onAdd={onAdd}
              remoteWorkerTarget={options.remoteWorkerTarget}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });
    return { onAdd, onClose };
  }

  it('preserves the clean local dialog with zero extra UI when worker-gateway is not enabled', () => {
    renderDialog({});
    expect(
      portal.querySelector('[data-testid="workspace-execution-target"]'),
    ).toBeNull();
    expect(
      portal.querySelector('[data-testid="workspace-remote-gateway-hint"]'),
    ).toBeNull();
    expect(portal.querySelector('#add-workspace-path')).not.toBeNull();
  });

  it('shows only a subtle non-intrusive hint when worker-gateway is enabled with zero paired nodes', () => {
    renderDialog({
      remoteWorkerTarget: {
        nodes: [],
        onRefreshNodes: vi.fn(),
        onSelectRemoteNode: vi.fn(),
      },
    });
    expect(
      portal.querySelector('[data-testid="workspace-execution-target"]'),
    ).toBeNull();
    const hint = portal.querySelector(
      '[data-testid="workspace-remote-gateway-hint"]',
    );
    expect(hint?.textContent).toContain(
      'qwen worker connect --server <gateway-url> --start',
    );
    expect(hint?.textContent).not.toContain('Local service');
    expect(portal.querySelector('#add-workspace-path')).not.toBeNull();
  });

  it('hides the local target while the directory is an SSH URL', () => {
    renderDialog({
      remoteWorkerTarget: {
        nodes: [makeWorkerNode()],
        onRefreshNodes: vi.fn(),
        onSelectRemoteNode: vi.fn(),
      },
    });
    const input = portal.querySelector<HTMLInputElement>(
      '#add-workspace-path',
    )!;
    act(() => setInputValue(input, 'ssh://alice@build-box/srv/project'));
    expect(portal.textContent).not.toContain('This machine');
    act(() => setInputValue(input, '/srv/project'));
    expect(portal.textContent).toContain('This machine');
  });

  it('presents Local vs Remote Worker choice, lists online/offline nodes, and hands off to remote bind', async () => {
    const macNode = makeWorkerNode({
      allowedRoots: ['/Users/wenshao/git', '/Users/wenshao/work'],
    });
    const offlineNode = makeWorkerNode({
      nodeId: 'node-linux-offline',
      displayName: 'Lab Linux',
      online: false,
      onlineState: 'OFFLINE',
      platform: 'linux',
      allowedRoots: ['/srv/work'],
    });
    const onSelectRemoteNode = vi.fn();
    const { onAdd } = renderDialog({
      remoteWorkerTarget: {
        nodes: [offlineNode, macNode],
        onRefreshNodes: vi.fn(),
        onSelectRemoteNode,
      },
    });

    const localRadio = portal.querySelector<HTMLButtonElement>(
      '[data-testid="workspace-target-local"]',
    )!;
    const remoteRadio = portal.querySelector<HTMLButtonElement>(
      '[data-testid="workspace-target-remote-worker"]',
    )!;
    expect(localRadio.getAttribute('aria-checked')).toBe('true');
    expect(hasCheckIcon(localRadio)).toBe(true);
    expect(hasCheckIcon(remoteRadio)).toBe(false);
    expect(localRadio.tabIndex).toBe(0);
    expect(remoteRadio.tabIndex).toBe(-1);
    expect(
      portal.querySelector(
        '[data-testid="workspace-target-remote-online-count"]',
      )?.textContent,
    ).toBe('1 online');
    expect(portal.querySelector('#add-workspace-path')).not.toBeNull();

    await act(async () => {
      remoteRadio.click();
    });

    expect(remoteRadio.getAttribute('aria-checked')).toBe('true');
    expect(remoteRadio.tabIndex).toBe(0);
    expect(localRadio.tabIndex).toBe(-1);
    expect(portal.querySelector('#add-workspace-path')).toBeNull();

    const options = Array.from(
      portal.querySelectorAll<HTMLButtonElement>(
        '[data-testid="workspace-remote-node-option"]',
      ),
    );
    expect(options).toHaveLength(2);
    expect(options[0]?.getAttribute('data-node-id')).toBe('node-mac-128');
    expect(options[0]?.getAttribute('aria-checked')).toBe('true');
    expect(hasCheckIcon(options[0]!)).toBe(true);
    expect(hasCheckIcon(options[1]!)).toBe(false);
    expect(options[0]?.tabIndex).toBe(0);
    expect(options[0]?.disabled).toBe(false);
    expect(options[0]?.textContent).toContain('/Users/wenshao/git (+1 more)');
    expect(
      options[0]?.querySelector(
        '[data-testid^="workspace-remote-node-version-"]',
      )?.textContent,
    ).toBe('v0.32.0');
    expect(options[1]?.disabled).toBe(true);
    expect(options[1]?.tabIndex).toBe(-1);
    expect(options[1]?.textContent).toContain('Offline');

    const continueButton = portal.querySelector<HTMLButtonElement>(
      '[data-testid="workspace-remote-continue-bind"]',
    )!;
    expect(continueButton.disabled).toBe(false);
    expect(continueButton.textContent).toContain('Continue on MacBook Pro');

    await act(async () => {
      continueButton.click();
    });

    expect(onSelectRemoteNode).toHaveBeenCalledTimes(1);
    expect(onSelectRemoteNode).toHaveBeenCalledWith(macNode);
    expect(onAdd).not.toHaveBeenCalled();
  });

  it('moves DOM focus and roving tabIndex across both radiogroups on Arrow/Home/End keys (C4)', async () => {
    const macA = makeWorkerNode({ nodeId: 'node-a', displayName: 'Alpha Mac' });
    const macB = makeWorkerNode({ nodeId: 'node-b', displayName: 'Beta Mac' });
    const onSelectRemoteNode = vi.fn();

    renderDialog({
      remoteWorkerTarget: {
        nodes: [macA, macB],
        onSelectRemoteNode,
      },
    });

    const localRadio = portal.querySelector<HTMLButtonElement>(
      '[data-testid="workspace-target-local"]',
    )!;
    const remoteRadio = portal.querySelector<HTMLButtonElement>(
      '[data-testid="workspace-target-remote-worker"]',
    )!;
    localRadio.focus();
    expect(document.activeElement).toBe(localRadio);

    const targetGroup = portal.querySelector<HTMLDivElement>(
      '[data-testid="workspace-execution-target"] [role="radiogroup"]',
    )!;
    await act(async () => {
      targetGroup.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      );
    });

    expect(remoteRadio.getAttribute('aria-checked')).toBe('true');
    expect(hasCheckIcon(remoteRadio)).toBe(true);
    expect(hasCheckIcon(localRadio)).toBe(false);
    expect(remoteRadio.tabIndex).toBe(0);
    expect(document.activeElement).toBe(remoteRadio);

    const nodeOptions = Array.from(
      portal.querySelectorAll<HTMLButtonElement>(
        '[data-testid="workspace-remote-node-option"]',
      ),
    );
    nodeOptions[0]!.focus();
    const nodeGroup = portal.querySelector<HTMLDivElement>(
      '[data-testid="workspace-remote-worker-picker"] [role="radiogroup"]',
    )!;
    await act(async () => {
      nodeGroup.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      );
    });

    expect(nodeOptions[1]!.getAttribute('aria-checked')).toBe('true');
    expect(hasCheckIcon(nodeOptions[1]!)).toBe(true);
    expect(hasCheckIcon(nodeOptions[0]!)).toBe(false);
    expect(nodeOptions[1]!.tabIndex).toBe(0);
    expect(nodeOptions[0]!.tabIndex).toBe(-1);
    expect(document.activeElement).toBe(nodeOptions[1]);

    const continueButton = portal.querySelector<HTMLButtonElement>(
      '[data-testid="workspace-remote-continue-bind"]',
    )!;
    expect(continueButton.textContent).toContain('Continue on Beta Mac');

    await act(async () => {
      continueButton.click();
    });
    expect(onSelectRemoteNode).toHaveBeenCalledWith(macB);
  });

  it('disables continue when all configured nodes are offline and lets the user refresh', async () => {
    const onRefreshNodes = vi.fn();
    renderDialog({
      remoteWorkerTarget: {
        nodes: [
          makeWorkerNode({
            nodeId: 'node-mac-offline',
            online: false,
            onlineState: 'OFFLINE',
          }),
        ],
        onRefreshNodes,
        onSelectRemoteNode: vi.fn(),
      },
    });

    await act(async () => {
      portal
        .querySelector<HTMLButtonElement>(
          '[data-testid="workspace-target-remote-worker"]',
        )
        ?.click();
    });

    expect(
      portal.querySelector('[data-testid="workspace-remote-no-online-nodes"]'),
    ).not.toBeNull();
    expect(
      portal.querySelector<HTMLButtonElement>(
        '[data-testid="workspace-remote-continue-bind"]',
      )?.disabled,
    ).toBe(true);

    await act(async () => {
      portal
        .querySelector<HTMLButtonElement>(
          '[data-testid="workspace-remote-nodes-refresh"]',
        )
        ?.click();
    });
    expect(onRefreshNodes).toHaveBeenCalledTimes(1);
  });

  it('never blocks local workspace creation when node lookup errors, and localizes copy in zh-CN', async () => {
    const onAdd = vi.fn(async () => undefined);
    renderDialog({
      language: 'zh-CN',
      onAdd,
      remoteWorkerTarget: {
        error: 'HTTP 503',
        nodes: [makeWorkerNode()],
        onSelectRemoteNode: vi.fn(),
      },
    });

    expect(portal.textContent).toContain('本机（Local）');
    expect(portal.textContent).toContain('远程 Worker 节点');
    expect(portal.textContent).toContain('刷新远程 Worker 节点失败');

    const input = portal.querySelector<HTMLInputElement>(
      '#add-workspace-path',
    )!;
    await act(async () => {
      setInputValue(input, '/root/git/fastjson2');
    });

    const form = portal.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
    });

    expect(onAdd).toHaveBeenCalledWith('/root/git/fastjson2', true);
  });

  it('forwards refs and spreads extra attributes on all new UI primitives (S4)', () => {
    const folderRef = React.createRef<HTMLSpanElement>();
    const pillRef = React.createRef<HTMLSpanElement>();
    const badgeRef = React.createRef<HTMLElement>();
    const sectionRef = React.createRef<HTMLDivElement>();
    const hintRef = React.createRef<HTMLParagraphElement>();

    act(() => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="en">
            <div>
              <RemoteWorkerFolderIcon ref={folderRef} data-probe="folder" />
              <WorkspaceExecutionPill ref={pillRef} remote data-probe="pill">
                Mac
              </WorkspaceExecutionPill>
              <PersonalWorkerWorkspaceBadge
                ref={badgeRef}
                variant="header"
                withTooltip
                workspaceLabel="fastjson2"
                meta={{
                  workspaceId: 'pw_e3690eef6ced117d',
                  nodeId: 'node-mac-128',
                  nodeDisplayName: 'MacBook Pro',
                  nodeState: 'OFFLINE',
                }}
                data-probe="badge"
              />
              <WorkspaceExecutionTargetSection
                ref={sectionRef}
                target="local"
                onTargetChange={vi.fn()}
                nodes={[makeWorkerNode()]}
                selectedNodeId=""
                onSelectedNodeIdChange={vi.fn()}
                onContinueRemoteBind={vi.fn()}
                data-probe="section"
              />
              <RemoteWorkerGatewayHint ref={hintRef} data-probe="hint" />
            </div>
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });

    expect(folderRef.current?.getAttribute('data-probe')).toBe('folder');
    expect(pillRef.current?.getAttribute('data-probe')).toBe('pill');
    expect(badgeRef.current?.tagName).toBe('BUTTON');
    expect(badgeRef.current?.getAttribute('data-probe')).toBe('badge');
    expect(badgeRef.current?.getAttribute('aria-label')).toContain(
      'MacBook Pro (Offline)',
    );
    expect(sectionRef.current?.getAttribute('data-probe')).toBe('section');
    expect(hintRef.current?.getAttribute('data-probe')).toBe('hint');
  });
});
