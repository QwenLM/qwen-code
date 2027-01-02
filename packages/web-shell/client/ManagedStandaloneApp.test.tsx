// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedAgentProvider } from './components/managed/managed-agent-provider';
import type { ManagedAgentWebShellProps } from './ManagedAgentWebShell';
import { managedSendBinding } from './daemon/managed-send-binding';

import {
  hasManagedAppMarker,
  ManagedStandaloneApp,
} from './ManagedStandaloneApp';

const gateway = vi.hoisted(() => ({
  props: [] as ManagedAgentWebShellProps[],
}));
vi.mock('./ManagedAgentWebShell', async () => {
  const { useContext, useRef } = await import('react');
  const { StandaloneContext } = await import('./config/standalone');
  const { FontScaleProvider } = await import('./typography/font-scale-context');
  const { FontScaleRootSync, useFontScale } = await import(
    './typography/useFontScale'
  );
  const { ManagedLocalOpsContext } = await import(
    './components/managed/ManagedStandaloneSidebar'
  );
  const { ImageProxyContext } = await import(
    './components/messages/image-proxy-auth'
  );
  const { I18nProvider } = await import('./i18n');
  function GatewayFontScaleProbe() {
    const standalone = useContext(StandaloneContext);
    const renderLocalOps = useContext(ManagedLocalOpsContext);
    const imageProxy = useContext(ImageProxyContext);
    const rootRef = useRef<HTMLDivElement>(null);
    const { scale } = useFontScale();
    return (
      <>
        <div
          data-testid="gateway-font-scale"
          data-standalone={String(standalone)}
          data-scale={String(scale)}
          data-local-ops={String(Boolean(renderLocalOps))}
          data-image-proxy-base-url={imageProxy?.baseUrl ?? ''}
          data-image-proxy-token={imageProxy?.token ?? ''}
        />
        <div ref={rootRef} data-testid="gateway-font-scale-root" />
        <FontScaleRootSync rootRef={rootRef} portalRoot={null} />
        {renderLocalOps && (
          <I18nProvider language="en">
            <div data-testid="gateway-local-ops-slot">{renderLocalOps()}</div>
          </I18nProvider>
        )}
      </>
    );
  }
  return {
    ManagedAgentWebShell: (props: ManagedAgentWebShellProps) => {
      gateway.props.push(props);
      // Mirrors the real shell: it mounts its own provider without a
      // `standalone` prop, so it resolves `StandaloneContext` from above.
      return (
        <>
          <button onClick={() => props.onSessionChange?.('session-new')}>
            Managed only
          </button>
          <FontScaleProvider>
            <GatewayFontScaleProbe />
          </FontScaleProvider>
        </>
      );
    },
  };
});

const BOOT = {
  mode: 'managed',
  productScope: 'local:installation-1',
  agentId: 'qwen-code',
  enableWorkspaceBinding: true,
};

describe('Managed standalone application', () => {
  let container: HTMLDivElement;
  let root: Root;
  const fetch = vi.fn();
  const renderShell = vi.fn((provider: ManagedAgentProvider) => (
    <div>Local and Managed: {String(provider.canCancel)}</div>
  ));

  beforeEach(() => {
    gateway.props = [];
    renderShell.mockClear();
    fetch.mockReset();
    vi.stubGlobal('fetch', fetch);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    document.querySelector('meta[name="qwen-managed-app"]')?.remove();
    window.history.replaceState(null, '', '/');
    vi.unstubAllGlobals();
  });

  it.each(['here', undefined, '', 123])(
    'binds only the boot provider for a matching instance (%s)',
    async (binding) => {
      fetch.mockResolvedValueOnce(
        Response.json({ ...BOOT, managedSubSessionBinding: binding }),
      );
      await act(async () =>
        root.render(<ManagedStandaloneApp>{renderShell}</ManagedStandaloneApp>),
      );
      const provider = renderShell.mock.calls.at(-1)![0];
      const caps = {
        features: [
          'session_sub_session_send',
          'session_sub_session_send_managed',
        ],
        managedSubSessionBinding: 'here',
      };
      const client = { supportsManagedSubSessionSend: true };
      expect(managedSendBinding(provider, caps, client)).toBe(
        binding === 'here' ? 'here' : undefined,
      );
      expect(managedSendBinding({ ...provider }, caps, client)).toBeUndefined();
      expect(
        managedSendBinding(
          provider,
          { ...caps, managedSubSessionBinding: 'other' },
          client,
        ),
      ).toBeUndefined();
      expect(
        managedSendBinding(
          provider,
          { ...caps, features: ['session_sub_session_send'] },
          client,
        ),
      ).toBeUndefined();
      expect(managedSendBinding(provider, caps, {})).toBeUndefined();
    },
  );

  it.each([false, true])(
    'does not infer Git access from URL or unrelated boot capabilities (managedOnly=%s)',
    async (managedOnly) => {
      window.history.replaceState(null, '', '/?enableWorkspaceGit=true');
      fetch.mockResolvedValueOnce(
        Response.json({ ...BOOT, managedOnly, localTelemetryAvailable: true }),
      );
      await act(async () =>
        root.render(<ManagedStandaloneApp>{renderShell}</ManagedStandaloneApp>),
      );
      if (managedOnly) {
        const props = gateway.props.at(-1)!;
        expect(props.enableWorkspaceBinding).toBe(true);
        expect(props.enableWorkspaceGit).not.toBe(true);
        expect(props.discoverWorkspaceGit).toBe(true);
      } else {
        const provider = renderShell.mock.calls.at(-1)![0];
        expect(provider.workspaceBinding).toBeDefined();
        expect(provider.workspaceGit).toBeUndefined();
        expect(provider.gitDiscovery?.capabilities).toBeTypeOf('function');
      }
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it.each([undefined, false, 'true', true])(
    'only accepts literal upgrade opt-in from boot: %s',
    async (enableDeploymentUpgrade) => {
      window.history.replaceState(null, '', '/?enableDeploymentUpgrade=true');
      fetch
        .mockResolvedValueOnce(
          Response.json({ ...BOOT, enableDeploymentUpgrade }),
        )
        .mockResolvedValueOnce(
          Response.json({
            ...BOOT,
            enableDeploymentUpgrade,
            managedOnly: true,
          }),
        );
      const child = vi.fn(() => null);
      for (const key of ['mixed', 'managed']) {
        await act(async () =>
          root.render(
            <ManagedStandaloneApp key={key}>{child}</ManagedStandaloneApp>,
          ),
        );
      }
      expect(child).toHaveBeenCalledWith(
        expect.anything(),
        enableDeploymentUpgrade === true,
      );
      expect(gateway.props.at(-1)?.enableDeploymentUpgrade).toBe(
        enableDeploymentUpgrade === true,
      );
    },
  );

  it('selects managed mode only from the server HTML marker', () => {
    window.history.replaceState(
      null,
      '',
      '/?managedProvider=java&managed=true',
    );
    expect(hasManagedAppMarker()).toBe(false);
    const marker = document.createElement('meta');
    marker.name = 'qwen-managed-app';
    marker.content = 'true';
    document.head.appendChild(marker);
    expect(hasManagedAppMarker()).toBe(true);
  });

  it('uses authenticated same-origin boot and Java provider without accepting browser identity', async () => {
    window.history.replaceState(
      null,
      '',
      '/?daemon=https://attacker.example&tenant=other&actor=other',
    );
    fetch.mockResolvedValue(
      new Response(
        JSON.stringify({
          ...BOOT,
          baseUrl: 'https://attacker.example',
          tenantId: 'attacker',
          signingKey: 'untrusted',
        }),
      ),
    );
    await act(async () => {
      root.render(
        <ManagedStandaloneApp daemonToken="browser-token" language="zh-CN">
          {renderShell}
        </ManagedStandaloneApp>,
      );
    });
    expect(fetch).toHaveBeenCalledWith(
      `${window.location.origin}/managed/boot`,
      expect.objectContaining({
        headers: { Authorization: 'Bearer browser-token' },
        cache: 'no-store',
        redirect: 'error',
      }),
    );
    expect(container.textContent).toBe('Local and Managed: true');
    const provider = renderShell.mock.calls.at(-1)?.[0];
    expect(provider?.workspaceBinding?.agentId).toBe('qwen-code');
    expect(provider?.storageKey).toBe(
      JSON.stringify([
        window.location.origin,
        BOOT.productScope,
        BOOT.agentId,
        'workspace-binding-v1',
      ]),
    );
    fetch.mockResolvedValueOnce(Response.json({ data: [], hasMore: false }));
    await provider?.listSessions({ clientId: 'browser-client' });
    expect(fetch.mock.calls.at(-1)?.[0]).toBe(
      `${window.location.origin}/api/agent/web-shell/v1/sessions/query`,
    );
    const request = fetch.mock.calls.at(-1)?.[1] as RequestInit;
    const headers = new Headers(request.headers);
    expect(headers.get('authorization')).toBe('Bearer browser-token');
    expect(headers.get('x-qwen-tenant-id')).toBeNull();
    expect(headers.get('x-qwen-actor-id')).toBeNull();
    expect(headers.get('x-qwen-signature')).toBeNull();
  });

  it('forwards only literal localTelemetryAvailable true into provider telemetry diagnostics', async () => {
    fetch.mockResolvedValueOnce(
      Response.json({ ...BOOT, localTelemetryAvailable: true }),
    );
    await act(async () =>
      root.render(
        <ManagedStandaloneApp daemonToken="browser-token">
          {renderShell}
        </ManagedStandaloneApp>,
      ),
    );
    expect(
      typeof renderShell.mock.calls.at(-1)?.[0]?.diagnostics?.getModelTelemetry,
    ).toBe('function');

    fetch.mockResolvedValueOnce(Response.json(BOOT));
    await act(async () =>
      root.render(
        <ManagedStandaloneApp daemonToken="browser-token-2">
          {renderShell}
        </ManagedStandaloneApp>,
      ),
    );
    expect(
      renderShell.mock.calls.at(-1)?.[0]?.diagnostics?.getModelTelemetry,
    ).toBeUndefined();
  });

  it('keeps the composed shell and provider stable across parent renders', async () => {
    fetch.mockResolvedValue(Response.json(BOOT));
    await act(async () =>
      root.render(
        <ManagedStandaloneApp daemonToken="browser-token">
          {renderShell}
        </ManagedStandaloneApp>,
      ),
    );
    const provider = renderShell.mock.calls.at(-1)?.[0];
    await act(async () =>
      root.render(
        <ManagedStandaloneApp daemonToken="browser-token" language="zh-CN">
          {renderShell}
        </ManagedStandaloneApp>,
      ),
    );
    expect(renderShell.mock.calls.at(-1)?.[0]).toBe(provider);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('boots the existing Managed-only UI without composing daemon contexts', async () => {
    window.history.replaceState(
      null,
      '',
      '/?managed=1&managedSession=session-kept',
    );
    fetch.mockResolvedValue(Response.json({ ...BOOT, managedOnly: true }));
    await act(async () =>
      root.render(
        <ManagedStandaloneApp daemonToken="browser-token" language="zh-CN">
          {renderShell}
        </ManagedStandaloneApp>,
      ),
    );
    expect(renderShell).not.toHaveBeenCalled();
    expect(container.textContent).toBe('Managed only');
    expect(fetch).toHaveBeenCalledOnce();
    expect(gateway.props.at(-1)).toMatchObject({
      baseUrl: window.location.origin,
      productScope: BOOT.productScope,
      agentId: 'qwen-code',
      enableWorkspaceBinding: true,
      language: 'zh-CN',
      sessionId: 'session-kept',
    });
    expect(await gateway.props.at(-1)?.getHeaders?.()).toEqual({
      Authorization: 'Bearer browser-token',
    });
    await act(async () => container.querySelector('button')?.click());
    expect(gateway.props.at(-1)?.sessionId).toBe('session-new');
    expect(
      new URL(window.location.href).searchParams.get('managedSession'),
    ).toBe('session-new');
    await act(async () => {
      window.history.replaceState(
        null,
        '',
        '/?managed=1&managedSession=session-kept',
      );
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(gateway.props.at(-1)?.sessionId).toBe('session-kept');
  });

  it('resolves the stored system font scale inside the Managed-only gateway surface', async () => {
    window.localStorage.setItem('qwen-code-web-shell-font-scale', 'system');
    document.documentElement.style.fontSize = '20px';
    try {
      fetch.mockResolvedValue(Response.json({ ...BOOT, managedOnly: true }));
      await act(async () =>
        root.render(
          <ManagedStandaloneApp daemonToken="browser-token" language="zh-CN">
            {renderShell}
          </ManagedStandaloneApp>,
        ),
      );
      const probe = container.querySelector<HTMLElement>(
        '[data-testid="gateway-font-scale"]',
      )!;
      const scaleRoot = container.querySelector<HTMLElement>(
        '[data-testid="gateway-font-scale-root"]',
      )!;
      expect(probe.dataset.standalone).toBe('true');
      expect(probe.dataset.scale).toBe('1.25');
      expect(probe.dataset.imageProxyBaseUrl).toBe(window.location.origin);
      expect(probe.dataset.imageProxyToken).toBe('browser-token');
      expect(scaleRoot.style.getPropertyValue('--web-shell-text-base')).toBe(
        '17.5px',
      );
    } finally {
      window.localStorage.clear();
      document.documentElement.style.fontSize = '';
    }
  });

  it('adds history only when the selected gateway Session changes', async () => {
    window.history.replaceState(
      null,
      '',
      '/?managed=1&managedSession=session-kept&view=history#fragment',
    );
    fetch.mockResolvedValue(Response.json({ ...BOOT, managedOnly: true }));
    await act(async () =>
      root.render(
        <ManagedStandaloneApp daemonToken="browser-token">
          {renderShell}
        </ManagedStandaloneApp>,
      ),
    );
    const initialLength = window.history.length;
    await act(async () =>
      gateway.props.at(-1)?.onSessionChange?.('session-kept'),
    );
    expect(window.history.length).toBe(initialLength);
    await act(async () =>
      gateway.props.at(-1)?.onSessionChange?.('session-new'),
    );
    expect(window.history.length).toBe(initialLength + 1);
    await act(async () =>
      gateway.props.at(-1)?.onSessionChange?.('session-new'),
    );
    expect(window.history.length).toBe(initialLength + 1);
    expect(gateway.props.at(-1)?.sessionId).toBe('session-new');
    expect(window.location.search).toContain('view=history');
    expect(window.location.hash).toBe('#fragment');
    await act(async () => gateway.props.at(-1)?.onSessionChange?.(undefined));
    expect(window.history.length).toBe(initialLength + 2);
    await act(async () => gateway.props.at(-1)?.onSessionChange?.(undefined));
    expect(window.history.length).toBe(initialLength + 2);
    expect(gateway.props.at(-1)?.sessionId).toBeUndefined();
  });

  it('supplies admitted local model presets to the new-task picker', async () => {
    const modelPresets = [{ agentId: 'agent_model_b', label: 'Model B' }];
    fetch.mockResolvedValue(Response.json({ ...BOOT, modelPresets }));
    await act(async () =>
      root.render(
        <ManagedStandaloneApp daemonToken="browser-token">
          {renderShell}
        </ManagedStandaloneApp>,
      ),
    );
    expect(
      renderShell.mock.calls.at(-1)?.[0]?.workspaceBinding?.modelPresets,
    ).toEqual(modelPresets);
  });

  it('keeps multiple local model choices on the built-in Agent', async () => {
    const modelPresets = [
      { agentId: 'qwen-code', modelId: 'model-a', label: 'A' },
      { agentId: 'qwen-code', modelId: 'model-b', label: 'B' },
    ];
    fetch.mockResolvedValue(Response.json({ ...BOOT, modelPresets }));
    await act(async () =>
      root.render(
        <ManagedStandaloneApp daemonToken="browser-token">
          {renderShell}
        </ManagedStandaloneApp>,
      ),
    );
    expect(
      renderShell.mock.calls.at(-1)?.[0]?.workspaceBinding?.modelPresets,
    ).toEqual(modelPresets);
  });

  it.each([
    ['en', 'Connecting…'],
    ['zh-CN', '正在连接…'],
    ['zh-TW', '正在連線…'],
    ['ru', 'Подключение…'],
  ] as const)('shows the boot status in %s', async (language, expected) => {
    fetch.mockReturnValue(new Promise(() => {}));
    await act(async () =>
      root.render(
        <ManagedStandaloneApp daemonToken="browser-token" language={language}>
          {renderShell}
        </ManagedStandaloneApp>,
      ),
    );
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      expected,
    );
    expect(renderShell).not.toHaveBeenCalled();
  });

  it.each([
    new Response('unavailable', { status: 503 }),
    new Response(JSON.stringify({ ...BOOT, mode: 'daemon' })),
    new Response(JSON.stringify({ ...BOOT, productScope: '' })),
    new Response(JSON.stringify({ ...BOOT, agentId: '' })),
    new Response(JSON.stringify({ ...BOOT, enableWorkspaceBinding: false })),
    Response.json({ ...BOOT, managedOnly: 'true' }),
    Response.json({ ...BOOT, localOpsAvailable: 'true' }),
    Response.json({ ...BOOT, localTelemetryAvailable: 'true' }),
    Response.json({ ...BOOT, modelPresets: null }),
    Response.json({
      ...BOOT,
      modelPresets: [{ modelId: 'model-a', label: 'A' }],
    }),
    Response.json({ ...BOOT, modelPresets: [{ agentId: ' ', label: 'A' }] }),
    Response.json({ ...BOOT, modelPresets: [{ agentId: 'a', label: ' ' }] }),
    Response.json({
      ...BOOT,
      modelPresets: [
        { agentId: 'a', label: 'A' },
        { agentId: 'a', label: 'B' },
      ],
    }),
  ])(
    'fails closed on unavailable or invalid boot options',
    async (response) => {
      fetch.mockResolvedValue(response);
      await act(async () =>
        root.render(
          <ManagedStandaloneApp daemonToken="browser-token">
            {renderShell}
          </ManagedStandaloneApp>,
        ),
      );
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
      expect(renderShell).not.toHaveBeenCalled();
    },
  );

  it('retries failed boot before composing the unified shell', async () => {
    fetch
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(BOOT)));
    await act(async () =>
      root.render(
        <ManagedStandaloneApp daemonToken="browser-token">
          {renderShell}
        </ManagedStandaloneApp>,
      ),
    );
    expect(renderShell).not.toHaveBeenCalled();
    await act(async () => container.querySelector('button')?.click());
    expect(container.textContent).toBe('Local and Managed: true');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('exposes ManagedLocalOpsContext only when managedOnly boot reports localOpsAvailable: true', async () => {
    fetch.mockResolvedValueOnce(Response.json({ ...BOOT, managedOnly: true }));
    await act(async () =>
      root.render(
        <ManagedStandaloneApp daemonToken="browser-token">
          {renderShell}
        </ManagedStandaloneApp>,
      ),
    );
    expect(
      container
        .querySelector('[data-testid="gateway-font-scale"]')
        ?.getAttribute('data-local-ops'),
    ).toBe('false');
    expect(
      container.querySelector('[data-testid="gateway-local-ops-slot"]'),
    ).toBeNull();

    fetch.mockResolvedValueOnce(
      Response.json({ ...BOOT, managedOnly: true, localOpsAvailable: false }),
    );
    await act(async () =>
      root.render(
        <ManagedStandaloneApp daemonToken="browser-token-2">
          {renderShell}
        </ManagedStandaloneApp>,
      ),
    );
    expect(
      container
        .querySelector('[data-testid="gateway-font-scale"]')
        ?.getAttribute('data-local-ops'),
    ).toBe('false');

    fetch
      .mockResolvedValueOnce(
        Response.json({ ...BOOT, managedOnly: true, localOpsAvailable: true }),
      )
      .mockResolvedValueOnce(
        Response.json({
          schemaVersion: 1,
          generatedAt: '2026-12-18T00:00:00.000Z',
          overallStatus: 'ok',
          dataDirectory: '/private/managed-local',
          java: {
            status: 'up',
            ready: true,
            httpStatus: 200,
            pid: 1234,
            pidAlive: true,
            actuatorStatus: 'UP',
            components: { readinessState: 'UP' },
            checkedAt: '2026-12-18T00:00:00.000Z',
            latencyMs: 5,
          },
          harness: {
            status: 'ok',
            pid: 1235,
            pidAlive: true,
            instanceId: 'managed-local',
            state: 'ACCEPTING',
            pollStatus: 'ok',
            startedAt: '2026-12-18T00:00:00.000Z',
            lastPollAt: '2026-12-18T00:00:00.000Z',
            updatedAt: '2026-12-18T00:00:00.000Z',
            stale: false,
          },
          storage: {
            status: 'ok',
            dataDirectoryBytes: 1024,
            dataDirectoryBytesTruncated: false,
            databaseBytes: 512,
            logsBytes: 256,
            diskFreeBytes: 1024 * 1024,
            diskTotalBytes: 2 * 1024 * 1024,
            diskUsedPercent: 50,
          },
          workers: {
            status: 'ok',
            total: 0,
            alive: 0,
            ready: 0,
            retiring: 0,
            retired: 0,
            stale: 0,
            truncated: false,
            itemsTruncated: false,
            items: [],
          },
          takeover: {
            startedAt: '2026-12-18T00:00:00.000Z',
            uptimeMs: 65_000,
            writerLeaseDurationMs: 60_000,
            leaseTakeoverRemainingMs: 0,
            leaseTakeoverActive: false,
            phase: 'steady',
            adoptableWorkers: 0,
          },
          logs: {
            sources: [
              {
                source: 'server',
                available: true,
                sizeBytes: 256,
                updatedAt: '2026-12-18T00:00:00.000Z',
              },
              {
                source: 'harness',
                available: true,
                sizeBytes: 128,
                updatedAt: '2026-12-18T00:00:00.000Z',
              },
            ],
          },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({ paired: false, running: false, enabled: false }),
      );
    await act(async () =>
      root.render(
        <ManagedStandaloneApp daemonToken="browser-token-3">
          {renderShell}
        </ManagedStandaloneApp>,
      ),
    );
    expect(
      container
        .querySelector('[data-testid="gateway-font-scale"]')
        ?.getAttribute('data-local-ops'),
    ).toBe('true');
    const opsSlot = container.querySelector(
      '[data-testid="gateway-local-ops-slot"]',
    );
    expect(opsSlot?.textContent).toContain('Local Managed runtime');
    expect(opsSlot?.textContent).toContain('Ready (UP)');
    expect(opsSlot?.textContent).toContain('Pair this machine');
    expect(opsSlot?.textContent).toContain('Access log');
    const workerCall = fetch.mock.calls.find(
      ([url]) => url === `${window.location.origin}/managed/local/worker`,
    );
    expect(new Headers(workerCall?.[1]?.headers).get('Authorization')).toBe(
      'Bearer browser-token-3',
    );
    const opsCall = fetch.mock.calls.find(([url]) =>
      String(url).endsWith('/managed/local/ops/status'),
    );
    expect(opsCall).toBeDefined();
    expect(new Headers(opsCall?.[1]?.headers).get('Authorization')).toBe(
      'Bearer browser-token-3',
    );
  });
});
