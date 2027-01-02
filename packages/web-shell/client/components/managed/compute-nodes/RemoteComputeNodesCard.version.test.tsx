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
import { makeWorkerNode } from './personal-worker-test-fixtures';
import { RemoteComputeNodesCard } from './RemoteComputeNodesCard';
import type { WorkerGatewayNode } from './worker-gateway-client';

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

  it('normalizes versions, shows inline guidance for outdated active nodes, and skips revoked/unknown', async () => {
    const request = makeGatewayRequest([
      makeWorkerNode({
        nodeId: 'pwn_old',
        displayName: 'Old Worker',
        clientVersion: 'v0.34.2',
        protocolVersion: 1,
      }),
      makeWorkerNode({
        nodeId: 'pwn_current',
        displayName: 'Current Worker',
        clientVersion: '0.35.1',
        protocolVersion: 1,
      }),
      makeWorkerNode({
        nodeId: 'pwn_newer',
        displayName: 'Newer Worker',
        clientVersion: '0.36.0',
        protocolVersion: 2,
      }),
      makeWorkerNode({
        nodeId: 'pwn_devbuild',
        displayName: 'Dev Build Worker',
        clientVersion: 'dev-build',
        protocolVersion: 1,
      }),
      makeWorkerNode({
        nodeId: 'pwn_unknown',
        displayName: 'Unknown Worker',
        clientVersion: 'unknown',
        protocolVersion: 1,
      }),
      makeWorkerNode({
        nodeId: 'pwn_dev',
        displayName: 'Dev Worker',
        clientVersion: 'dev',
        protocolVersion: 1,
      }),
      makeWorkerNode({
        nodeId: 'pwn_revoked',
        displayName: 'Revoked Worker',
        online: false,
        status: 'REVOKED',
        clientVersion: '0.33.0',
        protocolVersion: 1,
      }),
    ]);

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <RemoteComputeNodesCard
            request={request}
            expectedClientVersion="v0.35.1"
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
    expect(oldVersion?.getAttribute('title')).not.toContain('vv');

    const outdatedBadge = container.querySelector(
      '[data-testid="compute-node-outdated-pwn_old"]',
    );
    expect(outdatedBadge?.textContent).toBe('Update recommended');
    expect(
      container.querySelector(
        '[data-testid="compute-node-outdated-hint-pwn_old"]',
      )?.textContent,
    ).toContain('local Managed Agent v0.35.1');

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

    const devVersion = container.querySelector(
      '[data-testid="compute-node-version-pwn_devbuild"]',
    );
    expect(devVersion?.textContent).toBe('dev-build');
    expect(devVersion?.getAttribute('title')).toBe(
      'Worker dev-build · protocol v1',
    );
    expect(
      container.querySelector(
        '[data-testid="compute-node-outdated-pwn_devbuild"]',
      ),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="compute-node-outdated-pwn_dev"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="compute-node-version-pwn_dev"]'),
    ).toBeNull();
    expect(
      container.querySelector(
        '[data-testid="compute-node-version-pwn_unknown"]',
      ),
    ).toBeNull();

    expect(
      container.querySelector(
        '[data-testid="compute-node-version-pwn_revoked"]',
      )?.textContent,
    ).toBe('v0.33.0');
    expect(
      container.querySelector(
        '[data-testid="compute-node-outdated-pwn_revoked"]',
      ),
    ).toBeNull();
    expect(
      container.querySelector(
        '[data-testid="compute-node-outdated-hint-pwn_revoked"]',
      ),
    ).toBeNull();
  });

  it('renders localized zh-CN, zh-TW, and ja update badges when worker is outdated', async () => {
    const request = makeGatewayRequest([
      makeWorkerNode({
        nodeId: 'pwn_i18n',
        clientVersion: '0.34.0',
        protocolVersion: 1,
      }),
    ]);

    for (const [language, badge, protocol] of [
      ['zh-CN', '建议升级', '协议 v1'],
      ['zh-TW', '建議升級', '協定 v1'],
      ['ja', 'アップデート推奨', 'プロトコル v1'],
    ] as const) {
      await act(async () => {
        root.render(
          <I18nProvider language={language}>
            <RemoteComputeNodesCard
              request={request}
              expectedClientVersion="0.35.1"
            />
          </I18nProvider>,
        );
      });

      await vi.waitFor(() => {
        expect(
          container.querySelector(
            '[data-testid="compute-node-outdated-pwn_i18n"]',
          ),
        ).not.toBeNull();
      });

      const el = container.querySelector(
        '[data-testid="compute-node-outdated-pwn_i18n"]',
      );
      expect(el?.textContent).toBe(badge);
      expect(el?.getAttribute('title')).toContain(protocol);
    }
  });

  it('renders version, update badge, and inline hint in fleetOnly mode', async () => {
    const request = makeGatewayRequest([
      makeWorkerNode({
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
    expect(
      container.querySelector(
        '[data-testid="compute-node-outdated-hint-pwn_fleet"]',
      )?.textContent,
    ).toContain('local Managed Agent v0.35.1');
  });
});
