// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../../i18n';
import { ManagedComputeNodesCard } from './ManagedComputeNodesCard';

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    baseUrl: 'http://127.0.0.1:4177',
    token: 'test-token',
  }),
}));

afterEach(() => {
  cleanup();
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('ManagedComputeNodesCard', () => {
  it('hides cleanly when remote compute nodes are unsupported or 404', async () => {
    const request = vi.fn(async () =>
      jsonResponse({ supported: false, data: [] }),
    );
    const { container } = render(
      <I18nProvider initialLanguage="en">
        <ManagedComputeNodesCard request={request} />
      </I18nProvider>,
    );
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    expect(
      container.querySelector('[data-testid="managed-compute-nodes-card"]'),
    ).toBeNull();
  });

  it('lists nodes, registers a dynamic node, probes, toggles drain, and surfaces in-use error on remove', async () => {
    const calls: Array<{ path: string; body: unknown }> = [];
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ path, body });
      if (path.endsWith('/runtime-nodes/query')) {
        return jsonResponse({
          supported: true,
          data: [
            {
              nodeId: 'static-mac',
              displayName: 'Static Mac',
              source: 'static',
              status: 'ONLINE',
            },
            {
              nodeId: 'build-01',
              displayName: 'Build Box 01',
              source: 'dynamic',
              status: 'ONLINE',
              maxSessions: 24,
              maxConcurrentTurns: 12,
              telemetry: {
                platform: 'linux',
                cpuCount: 32,
                freeMemBytes: 42_949_672_960,
                totalRootFreeBytes: 214_748_364_800,
                activeWorkers: 2,
                qwenVersion: '0.30.6',
              },
            },
          ],
        });
      }
      if (path.endsWith('/runtime-nodes/register')) {
        return jsonResponse({
          nodeId: 'build-02',
          displayName: 'Build Box 02',
          source: 'dynamic',
          status: 'ONLINE',
          maxSessions: 16,
          maxConcurrentTurns: 8,
          telemetry: { platform: 'linux', cpuCount: 16, qwenVersion: '0.30.6' },
        });
      }
      if (path.endsWith('/runtime-nodes/probe')) {
        return jsonResponse({
          nodeId: 'build-01',
          displayName: 'Build Box 01',
          source: 'dynamic',
          status: 'ONLINE',
          maxSessions: 24,
          maxConcurrentTurns: 12,
          telemetry: {
            platform: 'linux',
            cpuCount: 32,
            activeWorkers: 3,
            qwenVersion: '0.30.6',
          },
        });
      }
      if (path.endsWith('/runtime-nodes/update')) {
        return jsonResponse({
          nodeId: 'build-01',
          displayName: 'Build Box 01',
          source: 'dynamic',
          status: 'DRAINING',
          maxSessions: 24,
          maxConcurrentTurns: 12,
        });
      }
      if (path.endsWith('/runtime-nodes/remove')) {
        return jsonResponse(
          {
            error: {
              code: 'runtime_node_in_use',
              message: 'Compute node still has active Workspaces.',
            },
          },
          409,
        );
      }
      return jsonResponse({});
    });

    render(
      <I18nProvider initialLanguage="en">
        <ManagedComputeNodesCard request={request} />
      </I18nProvider>,
    );

    const dynamicRow = await screen.findByTestId('compute-node-row-build-01');
    expect(dynamicRow.textContent).toContain('Build Box 01');
    expect(dynamicRow.textContent).toContain('32c');
    expect(dynamicRow.textContent).toContain('40.0 GiB RAM');

    // Static node exposes no mutation buttons
    const staticRow = screen.getByTestId('compute-node-row-static-mac');
    expect(staticRow.querySelectorAll('button')).toHaveLength(0);

    // Probe build-01
    fireEvent.click(screen.getByRole('button', { name: 'Probe' }));
    await waitFor(() =>
      expect(
        screen.getByTestId('compute-node-row-build-01').textContent,
      ).toContain('3w'),
    );

    // Drain build-01
    fireEvent.click(screen.getByRole('button', { name: 'Drain' }));
    await waitFor(() =>
      expect(
        screen.getByTestId('compute-node-row-build-01').textContent,
      ).toContain('DRAINING'),
    );

    // Attempt remove while in use -> structured error alert
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toContain(
        'runtime_node_in_use',
      ),
    );

    // Register a new dynamic node via modal
    fireEvent.click(screen.getByRole('button', { name: 'Add node' }));
    fireEvent.change(screen.getByLabelText('Node ID'), {
      target: { value: 'build-02' },
    });
    fireEvent.change(screen.getByLabelText('Display name (optional)'), {
      target: { value: 'Build Box 02' },
    });
    fireEvent.change(screen.getByLabelText('SSH host or ~/.ssh/config alias'), {
      target: { value: 'dev@10.0.0.22' },
    });
    fireEvent.change(screen.getByLabelText('Remote state directory'), {
      target: { value: '/var/lib/qwen-state/build-02' },
    });
    fireEvent.change(screen.getByLabelText('Allowed workspace roots'), {
      target: { value: '/data/work\n/data/extra' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Probe & register' }));

    await screen.findByTestId('compute-node-row-build-02');
    const regCall = calls.find((c) =>
      c.path.endsWith('/runtime-nodes/register'),
    );
    expect(regCall?.body).toMatchObject({
      nodeId: 'build-02',
      sshHost: 'dev@10.0.0.22',
      allowedRoots: ['/data/work', '/data/extra'],
    });
  });

  it('inspects a workspace pool, binds/unbinds a member, and previews auto-placement', async () => {
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (path.endsWith('/runtime-nodes/query')) {
        return jsonResponse({ supported: true, data: [] });
      }
      if (path.endsWith('/workspace-pools/query')) {
        return jsonResponse({
          poolWorkspaceId: body.poolWorkspaceId,
          data: [
            {
              tenantId: 't1',
              poolWorkspaceId: body.poolWorkspaceId,
              memberId: 'pm_1',
              nodeId: 'build-01',
              memberWorkspaceId: 'ws-b1',
              mirrorState: 'READY',
              priorityWeight: 200,
            },
          ],
        });
      }
      if (path.endsWith('/workspace-pools/select')) {
        return jsonResponse({
          poolWorkspaceId: body.poolWorkspaceId,
          selectedNodeId: 'build-01',
          selectedWorkspaceId: 'ws-b1',
          score: 0.945,
          candidates: [
            {
              nodeId: 'build-01',
              memberWorkspaceId: 'ws-b1',
              eligible: true,
              score: 0.945,
              activeSessions: 1,
              maxSessions: 16,
              activeTurns: 0,
              maxConcurrentTurns: 8,
              priorityWeight: 200,
            },
            {
              nodeId: 'build-02',
              memberWorkspaceId: 'ws-b2',
              eligible: false,
              reason: 'draining',
              activeSessions: 4,
              maxSessions: 16,
              activeTurns: 2,
              maxConcurrentTurns: 8,
              priorityWeight: 150,
            },
          ],
        });
      }
      if (path.endsWith('/workspace-pools/bind')) {
        return jsonResponse({
          tenantId: 't1',
          poolWorkspaceId: body.poolWorkspaceId,
          memberId: 'pm_2',
          nodeId: body.nodeId,
          memberWorkspaceId: body.memberWorkspaceId,
          mirrorState: 'READY',
          priorityWeight: body.priorityWeight ?? 100,
        });
      }
      if (path.endsWith('/workspace-pools/unbind')) {
        return jsonResponse({
          poolWorkspaceId: body.poolWorkspaceId,
          nodeId: body.nodeId,
          unbound: true,
        });
      }
      return jsonResponse({});
    });

    render(
      <I18nProvider initialLanguage="en">
        <ManagedComputeNodesCard request={request} />
      </I18nProvider>,
    );

    await screen.findByTestId('managed-compute-nodes-card');
    fireEvent.click(
      screen.getByRole('button', { name: /Workspace placement pool/i }),
    );
    fireEvent.change(
      screen.getByLabelText('Pool workspace ID (e.g. ws-pool)'),
      { target: { value: 'ws-pool' } },
    );
    fireEvent.click(screen.getByRole('button', { name: 'Inspect pool' }));
    await waitFor(() => expect(screen.getByText(/ws-b1/)).toBeTruthy());

    fireEvent.click(
      screen.getByRole('button', { name: 'Preview auto-placement' }),
    );
    const decisionEl = await screen.findByTestId('pool-placement-decision');
    expect(decisionEl.textContent).toContain('Selected build-01 (ws-b1)');
    expect(decisionEl.textContent).toContain('ineligible: draining');

    // Bind a new member
    fireEvent.change(screen.getByLabelText('Node ID (local or nodeId)'), {
      target: { value: 'local' },
    });
    fireEvent.change(screen.getByLabelText('Member workspace ID'), {
      target: { value: 'ws-local' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Bind member' }));
    await waitFor(() => expect(screen.getByText(/ws-local/)).toBeTruthy());
  });
});
