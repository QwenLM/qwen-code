/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * @vitest-environment jsdom
 */

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { PersonalWorkersDialog } from './PersonalWorkersDialog';
import {
  PersonalWorkerReattachBanner,
  PersonalWorkersTrigger,
} from './PersonalWorkersTrigger';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import {
  createPersonalWorkerClient,
  type PersonalWorkerClient,
} from './personal-worker-client';

function createMockClient(): PersonalWorkerClient {
  return {
    listNodes: vi.fn().mockResolvedValue({
      nodes: [
        {
          nodeId: 'pwn_alpha123',
          displayName: 'Alice MacBook',
          state: 'ACTIVE',
          onlineState: 'ONLINE',
          protocolVersion: 1,
          clientVersion: '0.31.0',
          platform: 'darwin',
          capabilities: ['files/1', 'fg-shell/1', 'bg-shell/1', 'terminal/1'],
          allowedRoots: ['/Users/alice/projects'],
          connectedAt: 1000,
          lastHeartbeatAt: 2000,
          revokedAt: 0,
          createdAt: 1000,
        },
      ],
    }),
    approvePairing: vi.fn().mockResolvedValue({
      pairingId: 'pwp_1',
      displayName: 'Home Linux',
      platform: 'linux',
      clientVersion: '0.31.0',
      state: 'APPROVED',
      expiresAt: 999999,
    }),
    denyPairing: vi.fn().mockResolvedValue({ status: 'denied' }),
    createEnrollmentToken: vi.fn().mockResolvedValue({
      pairingId: 'pwp_2',
      enrollmentToken: 'qw_enr_one_time_secret',
      displayName: 'NAS Box',
      expiresAt: 999999,
    }),
    renameNode: vi.fn(),
    revokeNode: vi.fn().mockResolvedValue({
      nodeId: 'pwn_alpha123',
      displayName: 'Alice MacBook',
      state: 'REVOKED',
      onlineState: 'OFFLINE',
      protocolVersion: 1,
      clientVersion: '0.31.0',
      platform: 'darwin',
      capabilities: [],
      allowedRoots: [],
      connectedAt: 1000,
      lastHeartbeatAt: 2000,
      revokedAt: 3000,
      createdAt: 1000,
    }),
    checkDirectory: vi.fn().mockResolvedValue({
      exists: true,
      isDirectory: true,
      allowed: true,
      canonicalPath: '/Users/alice/projects/app',
    }),
    registerWorkspace: vi.fn().mockResolvedValue({
      workspaceId: 'ws_personal_1',
      storageId: 'pw_storage_1',
      nodeId: 'pwn_alpha123',
      canonicalRoot: '/Users/alice/projects/app',
      displayName: 'My App',
      created: true,
    }),
  };
}

describe('PersonalWorkersDialog', () => {
  afterEach(() => {
    cleanup();
  });

  it('renders devices, approves pairing codes, mints enrollment tokens, and registers local directories', async () => {
    const client = createMockClient();
    const onWorkspaceRegistered = vi.fn();

    render(
      <I18nProvider>
        <PersonalWorkersDialog
          open={true}
          onOpenChange={() => {}}
          client={client}
          serverOrigin="https://cloud.example.com"
          onWorkspaceRegistered={onWorkspaceRegistered}
        />
      </I18nProvider>,
    );

    expect(
      (await screen.findAllByText('Alice MacBook')).length,
    ).toBeGreaterThan(0);
    expect(screen.getByText('ONLINE')).toBeTruthy();
    expect(screen.getByText('terminal/1')).toBeTruthy();
    expect(screen.getByText('bg-shell/1')).toBeTruthy();

    // Approve Device Flow pairing code
    fireEvent.change(screen.getByLabelText('Pairing Code'), {
      target: { value: 'ABCD-EFGH' },
    });
    fireEvent.click(screen.getByText('Approve Pairing Code'));
    await waitFor(() => {
      expect(client.approvePairing).toHaveBeenCalledWith(
        'ABCD-EFGH',
        undefined,
      );
    });
    expect(
      await screen.findByText(/Approved device "Home Linux"/),
    ).toBeTruthy();

    // Generate one-time enrollment token
    fireEvent.click(screen.getByText('Generate One-Time Enrollment Token'));
    expect(await screen.findByText(/qw_enr_one_time_secret/)).toBeTruthy();

    // Check directory & register Workspace
    fireEvent.change(screen.getByLabelText('Local Directory Path'), {
      target: { value: '/Users/alice/projects/app' },
    });
    fireEvent.change(screen.getByLabelText('Workspace Name (optional)'), {
      target: { value: 'My App' },
    });
    fireEvent.click(screen.getByText('Check Directory'));
    expect(
      await screen.findByText('Allowed directory: /Users/alice/projects/app'),
    ).toBeTruthy();

    fireEvent.click(screen.getByText('Register Workspace'));
    await waitFor(() => {
      expect(client.registerWorkspace).toHaveBeenCalledWith({
        nodeId: 'pwn_alpha123',
        path: '/Users/alice/projects/app',
        displayName: 'My App',
      });
    });
    expect(onWorkspaceRegistered).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: 'ws_personal_1',
        canonicalRoot: '/Users/alice/projects/app',
      }),
    );

    // Revoke device
    fireEvent.click(screen.getByText('Revoke'));
    await waitFor(() => {
      expect(client.revokeNode).toHaveBeenCalledWith('pwn_alpha123');
    });
  });

  it('opens the dialog from PersonalWorkersTrigger without eager network fetches', async () => {
    const client = createMockClient();

    render(
      <I18nProvider>
        <PersonalWorkersTrigger client={client} />
      </I18nProvider>,
    );

    expect(client.listNodes).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Personal Workers'));
    await waitFor(() => {
      expect(client.listNodes).toHaveBeenCalledTimes(1);
    });
    expect(await screen.findByText('Personal NAT Workers')).toBeTruthy();
  });

  it('guards rapid double-click on Revoke and surfaces clean errors on non-JSON 502 responses', async () => {
    const httpClient = createPersonalWorkerClient({
      apiBaseUrl: '/api/agent/web-shell/v1',
      fetchImpl: vi.fn().mockResolvedValue({
        ok: false,
        status: 502,
        text: async () => '<html><body>502 Bad Gateway</body></html>',
      } as unknown as Response),
    });
    await expect(httpClient.listNodes()).rejects.toThrow(
      'Personal worker request failed (502)',
    );

    let resolveRevoke!: (value: unknown) => void;
    const client = createMockClient();
    client.revokeNode = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRevoke = resolve;
        }),
    );

    render(
      <I18nProvider>
        <PersonalWorkersDialog
          open={true}
          onOpenChange={() => {}}
          client={client}
        />
      </I18nProvider>,
    );

    const revokeBtn = await screen.findByRole('button', { name: 'Revoke' });
    fireEvent.click(revokeBtn);
    fireEvent.click(revokeBtn);
    expect(client.revokeNode).toHaveBeenCalledTimes(1);

    resolveRevoke({
      nodeId: 'pwn_alpha123',
      displayName: 'Alice MacBook',
      state: 'REVOKED',
      onlineState: 'OFFLINE',
      protocolVersion: 1,
      clientVersion: '0.31.0',
      platform: 'darwin',
      capabilities: [],
      allowedRoots: [],
      connectedAt: 1000,
      lastHeartbeatAt: 2000,
      revokedAt: 3000,
      createdAt: 1000,
    });
    await waitFor(() => {
      expect(screen.getByText(/Revoked device pwn_alpha123/)).toBeTruthy();
    });
  });

  it('reuses provider baseUrl, auth headers, and serverOrigin via createJavaManagedAgentProvider (Thread #8)', async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchMock = vi.fn().mockImplementation(async (url, init) => {
      const headers: Record<string, string> = {};
      if (init?.headers) {
        new Headers(init.headers).forEach((v, k) => {
          headers[k] = v;
        });
      }
      calls.push({ url: String(url), headers });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ nodes: [] }),
      } as unknown as Response;
    });

    const disabledProvider = createJavaManagedAgentProvider({
      baseUrl: 'https://cloud.example.com/managed',
      fetch: fetchMock,
    });
    expect(disabledProvider.personalWorkers).toBeUndefined();

    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://cloud.example.com/managed',
      enablePersonalWorkers: true,
      getHeaders: async () => ({
        'X-Qwen-Tenant-Id': 'tenant-custom',
        'X-Custom-Signature': 'sig-abc',
      }),
      fetch: fetchMock,
    });

    expect(provider.personalWorkers).toBeDefined();
    expect(provider.personalWorkers?.serverOrigin).toBe(
      'https://cloud.example.com/managed',
    );

    render(
      <I18nProvider>
        <PersonalWorkersTrigger
          client={provider.personalWorkers!.client}
          serverOrigin={provider.personalWorkers?.serverOrigin}
        />
      </I18nProvider>,
    );

    fireEvent.click(screen.getByText('Personal Workers'));
    await waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    expect(calls[0].url).toBe(
      'https://cloud.example.com/managed/api/agent/web-shell/v1/personal-workers/list',
    );
    expect(calls[0].headers['x-qwen-tenant-id']).toBe('tenant-custom');
    expect(calls[0].headers['x-custom-signature']).toBe('sig-abc');
    expect(
      await screen.findByText(
        /qwen worker connect --server https:\/\/cloud\.example\.com\/managed/,
      ),
    ).toBeTruthy();
  });

  it('shows PersonalWorkerReattachBanner confirm button only to device owner and confirms restart (Thread #8)', async () => {
    const confirmSessionReattach = vi.fn().mockResolvedValue({
      sessionId: 'sess-pw-1',
      workspaceId: 'ws-pw-1',
      nodeId: 'pwn_alpha123',
      recovered: true,
      state: 'recovered',
      releasedBindings: 1,
    });
    const client: PersonalWorkerClient = {
      ...createMockClient(),
      confirmSessionReattach,
    };
    const onConfirmed = vi.fn();

    const { rerender } = render(
      <I18nProvider>
        <PersonalWorkerReattachBanner
          sessionId="sess-pw-1"
          recovery={{
            state: 'user_action_required',
            reasonCode: 'personal_worker_restarted_during_execution',
            nextTurnAllowed: false,
            actions: {
              recheck: false,
              cancel: false,
              continueInNewSession: true,
              confirmPersonalWorkerReattach: false,
            },
            interruptedToolSummary:
              'Alice Mac restarted during tool execution (run_shell_command).',
          }}
          client={client}
          onConfirmed={onConfirmed}
        />
      </I18nProvider>,
    );

    expect(
      screen.getByText(
        'Alice Mac restarted during tool execution (run_shell_command).',
      ),
    ).toBeTruthy();
    expect(
      screen.queryByRole('button', {
        name: 'Confirm device restart & reconnect',
      }),
    ).toBeNull();

    rerender(
      <I18nProvider>
        <PersonalWorkerReattachBanner
          sessionId="sess-pw-1"
          recovery={{
            state: 'user_action_required',
            reasonCode: 'personal_worker_restarted_during_execution',
            nextTurnAllowed: false,
            actions: {
              recheck: false,
              cancel: false,
              continueInNewSession: true,
              confirmPersonalWorkerReattach: true,
            },
            interruptedToolSummary:
              'Alice Mac restarted during tool execution (run_shell_command).',
          }}
          client={client}
          onConfirmed={onConfirmed}
        />
      </I18nProvider>,
    );

    const confirmBtn = screen.getByRole('button', {
      name: 'Confirm device restart & reconnect',
    });
    fireEvent.click(confirmBtn);
    await waitFor(() => {
      expect(confirmSessionReattach).toHaveBeenCalledWith('sess-pw-1');
    });
    expect(onConfirmed).toHaveBeenCalledTimes(1);
  });

  it('ignores stale directory probe results and clears one-time tokens on close or client switch', async () => {
    let resolveSlowProbe!: (value: {
      exists: boolean;
      isDirectory: boolean;
      allowed: boolean;
      canonicalPath: string;
    }) => void;
    const clientA = createMockClient();
    clientA.checkDirectory = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSlowProbe = resolve;
        }),
    );

    const { rerender } = render(
      <I18nProvider>
        <PersonalWorkersDialog
          open={true}
          onOpenChange={() => {}}
          client={clientA}
          serverOrigin="https://cloud.example.com"
        />
      </I18nProvider>,
    );

    await screen.findAllByText('Alice MacBook');

    // Start slow probe for /Users/alice/projects/old
    fireEvent.change(screen.getByLabelText('Local Directory Path'), {
      target: { value: '/Users/alice/projects/old' },
    });
    fireEvent.click(screen.getByText('Check Directory'));
    await waitFor(() => {
      expect(clientA.checkDirectory).toHaveBeenCalledTimes(1);
    });

    // User changes path before slow probe settles
    fireEvent.change(screen.getByLabelText('Local Directory Path'), {
      target: { value: '/Users/alice/projects/new' },
    });

    // Slow probe settles for old path; must not overwrite or steer register
    resolveSlowProbe({
      exists: true,
      isDirectory: true,
      allowed: true,
      canonicalPath: '/Users/alice/projects/old',
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(
      screen.queryByText('Allowed directory: /Users/alice/projects/old'),
    ).toBeNull();

    // Register must send the current /new path, not stale /old canonicalPath
    fireEvent.click(screen.getByText('Register Workspace'));
    await waitFor(() => {
      expect(clientA.registerWorkspace).toHaveBeenCalledWith({
        nodeId: 'pwn_alpha123',
        path: '/Users/alice/projects/new',
        displayName: undefined,
      });
    });

    // Generate one-time token, then close dialog -> token cleared on reopen
    fireEvent.click(screen.getByText('Generate One-Time Enrollment Token'));
    expect(await screen.findByText(/qw_enr_one_time_secret/)).toBeTruthy();

    rerender(
      <I18nProvider>
        <PersonalWorkersDialog
          open={false}
          onOpenChange={() => {}}
          client={clientA}
          serverOrigin="https://cloud.example.com"
        />
      </I18nProvider>,
    );
    rerender(
      <I18nProvider>
        <PersonalWorkersDialog
          open={true}
          onOpenChange={() => {}}
          client={clientA}
          serverOrigin="https://cloud.example.com"
        />
      </I18nProvider>,
    );
    await screen.findAllByText('Alice MacBook');
    expect(screen.queryByText(/qw_enr_one_time_secret/)).toBeNull();

    // Generate again, then switch client (tenant/actor switch) -> token cleared
    fireEvent.click(screen.getByText('Generate One-Time Enrollment Token'));
    expect(await screen.findByText(/qw_enr_one_time_secret/)).toBeTruthy();

    const clientB = createMockClient();
    clientB.listNodes = vi.fn().mockResolvedValue({ nodes: [] });
    rerender(
      <I18nProvider>
        <PersonalWorkersDialog
          open={true}
          onOpenChange={() => {}}
          client={clientB}
          serverOrigin="https://cloud.example.com"
        />
      </I18nProvider>,
    );
    await waitFor(() => {
      expect(clientB.listNodes).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByText(/qw_enr_one_time_secret/)).toBeNull();
  });
});
