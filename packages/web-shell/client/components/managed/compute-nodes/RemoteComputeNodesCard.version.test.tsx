/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../../i18n';
import { RemoteComputeNodesCard } from './RemoteComputeNodesCard';
import type { WorkerGatewayNode } from './worker-gateway-client';

function makeNode(
  overrides: Partial<WorkerGatewayNode> = {},
): WorkerGatewayNode {
  return {
    nodeId: 'pwn_1',
    displayName: 'Build Mac',
    platform: 'darwin',
    online: true,
    onlineState: 'ONLINE',
    status: 'active',
    protocolVersion: 1,
    clientVersion: '0.35.0',
    allowShell: true,
    allowedRoots: ['/Users/alice/Work'],
    capabilities: ['files/1', 'shell/1'],
    ...overrides,
  };
}

function makeGatewayRequest(nodes: readonly WorkerGatewayNode[]) {
  return vi.fn(async (path: string) => {
    if (path === '/v1/personal-workers/nodes') {
      return new Response(JSON.stringify({ nodes }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (path === '/v1/personal-workers/workspaces') {
      return new Response(JSON.stringify({ workspaces: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('not found', { status: 404 });
  });
}

describe('RemoteComputeNodesCard version display and drift hints', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('shows protocol version in tooltip and flags outdated remote workers', async () => {
    const request = makeGatewayRequest([
      makeNode({
        nodeId: 'pwn_old',
        displayName: 'Old Worker',
        clientVersion: '0.34.2',
        protocolVersion: 1,
      }),
      makeNode({
        nodeId: 'pwn_current',
        displayName: 'Current Worker',
        clientVersion: '0.35.1',
        protocolVersion: 1,
      }),
      makeNode({
        nodeId: 'pwn_newer',
        displayName: 'Newer Worker',
        clientVersion: '0.36.0',
        protocolVersion: 2,
      }),
      makeNode({
        nodeId: 'pwn_dev',
        displayName: 'Dev Worker',
        clientVersion: 'dev-build',
        protocolVersion: 1,
      }),
    ]);

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <RemoteComputeNodesCard
            request={request}
            expectedClientVersion="0.35.1"
          />
        </I18nProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-testid="compute-node-version-pwn_old"]'),
      ).not.toBeNull();
    });

    const oldVersion = container.querySelector(
      '[data-testid="compute-node-version-pwn_old"]',
    );
    expect(oldVersion?.textContent).toBe('v0.34.2');
    expect(oldVersion?.getAttribute('title')).toContain('protocol v1');
    expect(oldVersion?.getAttribute('title')).toContain('v0.35.1');

    const outdatedBadge = container.querySelector(
      '[data-testid="compute-node-outdated-pwn_old"]',
    );
    expect(outdatedBadge?.textContent).toBe('Update recommended');

    const currentVersion = container.querySelector(
      '[data-testid="compute-node-version-pwn_current"]',
    );
    expect(currentVersion?.textContent).toBe('v0.35.1');
    expect(currentVersion?.getAttribute('title')).toBe(
      'Worker v0.35.1 · protocol v1',
    );
    expect(
      container.querySelector(
        '[data-testid="compute-node-outdated-pwn_current"]',
      ),
    ).toBeNull();

    const newerVersion = container.querySelector(
      '[data-testid="compute-node-version-pwn_newer"]',
    );
    expect(newerVersion?.getAttribute('title')).toBe(
      'Worker v0.36.0 · protocol v2',
    );
    expect(
      container.querySelector(
        '[data-testid="compute-node-outdated-pwn_newer"]',
      ),
    ).toBeNull();

    expect(
      container.querySelector('[data-testid="compute-node-outdated-pwn_dev"]'),
    ).toBeNull();
  });

  it('renders localized Chinese (zh-CN and zh-TW) update badges when worker is outdated', async () => {
    const request = makeGatewayRequest([
      makeNode({
        nodeId: 'pwn_zh',
        clientVersion: '0.34.0',
        protocolVersion: 1,
      }),
    ]);

    await act(async () => {
      root.render(
        <I18nProvider language="zh-CN">
          <RemoteComputeNodesCard
            request={request}
            expectedClientVersion="0.35.1"
          />
        </I18nProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-testid="compute-node-outdated-pwn_zh"]'),
      ).not.toBeNull();
    });

    const zhCnBadge = container.querySelector(
      '[data-testid="compute-node-outdated-pwn_zh"]',
    );
    expect(zhCnBadge?.textContent).toBe('建议升级');
    expect(zhCnBadge?.getAttribute('title')).toContain('协议 v1');

    await act(async () => {
      root.render(
        <I18nProvider language="zh-TW">
          <RemoteComputeNodesCard
            request={request}
            expectedClientVersion="0.35.1"
          />
        </I18nProvider>,
      );
    });

    const zhTwBadge = container.querySelector(
      '[data-testid="compute-node-outdated-pwn_zh"]',
    );
    expect(zhTwBadge?.textContent).toBe('建議升級');
    expect(zhTwBadge?.getAttribute('title')).toContain('協定 v1');
  });

  it('renders version and update badge in fleetOnly mode', async () => {
    const request = makeGatewayRequest([
      makeNode({
        nodeId: 'pwn_fleet',
        displayName: 'Runner Host',
        clientVersion: '0.34.0',
        protocolVersion: 1,
        fleet: { enabled: true },
      }),
    ]);

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <RemoteComputeNodesCard
            request={request}
            fleetOnly
            pollingPaused
            expectedClientVersion="0.35.1"
          />
        </I18nProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(
        container.querySelector(
          '[data-testid="compute-node-version-pwn_fleet"]',
        ),
      ).not.toBeNull();
    });

    expect(
      container.querySelector('[data-testid="compute-node-version-pwn_fleet"]')
        ?.textContent,
    ).toBe('v0.34.0');
    expect(
      container.querySelector('[data-testid="compute-node-outdated-pwn_fleet"]')
        ?.textContent,
    ).toBe('Update recommended');
  });
});
