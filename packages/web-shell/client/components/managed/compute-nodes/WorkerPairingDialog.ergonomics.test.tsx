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
import { COMPUTE_NODES_MESSAGES_EN } from './compute-nodes-messages';
import { WorkerPairingDialog } from './WorkerPairingDialog';
import { createWorkerGatewayClient } from './worker-gateway-client';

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

describe('WorkerPairingDialog loopback SSH tunnel guidance & --token-stdin', () => {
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

  it('shows SSH reverse-tunnel guidance for loopback URLs, hides it for HTTPS URLs, and copies the tunnel & --token-stdin commands', async () => {
    const request = vi.fn(async (path: string) => {
      if (path === '/managed/local/ops/status') {
        return jsonResponse({
          workerGateway: { enabled: true, publicUrl: 'http://127.0.0.1:8780' },
        });
      }
      if (path === '/v1/personal-workers/enrollment-tokens') {
        return jsonResponse({
          pairingId: 'pair-loopback',
          enrollmentToken: 'qw_enr_stdin_secret',
          displayName: 'MacBook',
          expiresAt: Date.now() + 600_000,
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

    // Step 1 shows loopback tunnel guidance with detected port 8780.
    expect(
      portalRoot.querySelector('[data-testid="loopback-tunnel-command"]')
        ?.textContent,
    ).toBe(
      'ssh -N -o ExitOnForwardFailure=yes -R "127.0.0.1:8780:127.0.0.1:8780" user@remote-host',
    );

    await act(async () => {
      findButtonByText(portalRoot, 'Copy SSH command')!.click();
    });
    expect(writeClipboardMock).toHaveBeenCalledWith(
      'ssh -N -o ExitOnForwardFailure=yes -R "127.0.0.1:8780:127.0.0.1:8780" user@remote-host',
    );

    // Editing server to a non-loopback HTTPS URL hides the tunnel callout.
    const serverInput = portalRoot.querySelector<HTMLInputElement>(
      '#worker-enrollment-server',
    )!;
    await act(async () => {
      setInputValue(serverInput, 'https://gw.example.com');
    });
    expect(
      portalRoot.querySelector('[data-testid="loopback-tunnel-guidance"]'),
    ).toBeNull();

    // Switching back to loopback IPv6 updates the SSH command accordingly.
    await act(async () => {
      setInputValue(serverInput, 'http://[::1]:8780');
    });
    expect(
      portalRoot.querySelector('[data-testid="loopback-tunnel-command"]')
        ?.textContent,
    ).toBe(
      'ssh -N -o ExitOnForwardFailure=yes -R "[::1]:8780:[::1]:8780" user@remote-host',
    );

    // Generate enrollment command and verify Step 2 keeps tunnel guidance and uses --token-stdin.
    const rootInput = portalRoot.querySelector<HTMLInputElement>(
      '#worker-enrollment-root',
    )!;
    await act(async () => {
      setInputValue(serverInput, 'http://127.0.0.1:8780');
      setInputValue(rootInput, '/Users/alice/git');
    });
    await act(async () => {
      findButtonByText(portalRoot, 'Generate enrollment token')!.click();
    });

    const command = portalRoot.querySelector(
      '[data-testid="enrollment-command-value"]',
    )?.textContent;
    expect(command).toBe(
      "printf '%s' 'qw_enr_stdin_secret' | qwen worker connect --server http://127.0.0.1:8780 --root /Users/alice/git --token-stdin --start",
    );
    expect(command).not.toContain(' --token ');
    expect(
      portalRoot.querySelector('[data-testid="loopback-tunnel-command"]')
        ?.textContent,
    ).toBe(
      'ssh -N -o ExitOnForwardFailure=yes -R "127.0.0.1:8780:127.0.0.1:8780" user@remote-host',
    );
  });

  it('resolves managed-local Worker Gateway port 8780 over daemon port 4170 in Step 1, Step 2, and Device Code tab', async () => {
    const request = vi.fn(async (path: string) => {
      if (path === '/managed/local/ops/status') {
        return jsonResponse({
          workerGateway: { enabled: true, publicUrl: 'http://127.0.0.1:8780' },
        });
      }
      if (path === '/v1/personal-workers/enrollment-tokens') {
        return jsonResponse({
          pairingId: 'pair-8780',
          enrollmentToken: 'qw_enr_port_8780',
          displayName: 'Remote Mac',
          expiresAt: Date.now() + 600_000,
        });
      }
      return jsonResponse({ node: null });
    });
    const client = createWorkerGatewayClient({ request });

    // Simulate DaemonStatusDialog passing daemon baseUrl (4170) as gatewayOrigin.
    await renderWithShell(
      <WorkerPairingDialog
        open
        onOpenChange={() => {}}
        client={client}
        gatewayOrigin="http://127.0.0.1:4170"
      />,
    );

    // Step 1 updates from 4170 to discovered Worker Gateway port 8780.
    await vi.waitFor(() => {
      expect(
        portalRoot.querySelector<HTMLInputElement>('#worker-enrollment-server')
          ?.value,
      ).toBe('http://127.0.0.1:8780');
      expect(
        portalRoot.querySelector('[data-testid="loopback-tunnel-command"]')
          ?.textContent,
      ).toBe(
        'ssh -N -o ExitOnForwardFailure=yes -R "127.0.0.1:8780:127.0.0.1:8780" user@remote-host',
      );
    });

    // Device code tab also shows Worker Gateway port 8780 (not 4170).
    const deviceTab = Array.from(
      portalRoot.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ).find((tab) => tab.textContent?.trim() === 'Device code')!;
    await act(async () => {
      deviceTab.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0 }),
      );
      deviceTab.click();
    });
    expect(
      portalRoot.querySelector('[data-testid="loopback-tunnel-command"]')
        ?.textContent,
    ).toBe(
      'ssh -N -o ExitOnForwardFailure=yes -R "127.0.0.1:8780:127.0.0.1:8780" user@remote-host',
    );

    // Switch back to Enrollment token tab and verify Step 2 uses 8780.
    const enrollTab = Array.from(
      portalRoot.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ).find((tab) => tab.textContent?.trim() === 'Enrollment token')!;
    await act(async () => {
      enrollTab.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0 }),
      );
      enrollTab.click();
    });
    await act(async () => {
      setInputValue(
        portalRoot.querySelector<HTMLInputElement>('#worker-enrollment-root')!,
        '/Users/alice/git',
      );
    });
    await act(async () => {
      findButtonByText(portalRoot, 'Generate enrollment token')!.click();
    });
    expect(
      portalRoot.querySelector('[data-testid="enrollment-command-value"]')
        ?.textContent,
    ).toBe(
      "printf '%s' 'qw_enr_port_8780' | qwen worker connect --server http://127.0.0.1:8780 --root /Users/alice/git --token-stdin --start",
    );
    expect(
      portalRoot.querySelector('[data-testid="loopback-tunnel-command"]')
        ?.textContent,
    ).toBe(
      'ssh -N -o ExitOnForwardFailure=yes -R "127.0.0.1:8780:127.0.0.1:8780" user@remote-host',
    );
  });

  it.each([
    {
      label: 'control newline',
      token: 'tok_bad\nrm -rf /',
      rootPath: '/srv/app',
      expectedError: /invalid enrollment token/,
    },
    {
      label: 'lone UTF-16 surrogate',
      token: 'tok_\uD800_bad',
      rootPath: '/srv/app',
      expectedError: /invalid enrollment token/,
    },
    {
      label: 'Windows smart quote',
      token: 'tok_\u2019_bad',
      rootPath: 'C:\\Projects\\ok',
      expectedError: /invalid enrollment token/,
    },
    {
      label: 'Windows cmd.exe metacharacter',
      token: 'tok&calc',
      rootPath: 'C:\\Projects\\ok',
      expectedError: /invalid enrollment token/,
    },
  ])(
    'rejects gateway enrollment token with $label without crashing render',
    async ({ token, rootPath, expectedError }) => {
      const client = createWorkerGatewayClient({
        request: async (path: string) => {
          if (path === '/v1/personal-workers/enrollment-tokens') {
            return jsonResponse({
              pairingId: 'pair-bad',
              enrollmentToken: token,
              displayName: 'Bad',
              expiresAt: Date.now() + 60_000,
            });
          }
          return jsonResponse({ node: null });
        },
      });

      await renderWithShell(
        <WorkerPairingDialog
          open
          onOpenChange={() => {}}
          client={client}
          gatewayOrigin="https://gw.example.com"
        />,
      );
      await act(async () => {
        setInputValue(
          portalRoot.querySelector<HTMLInputElement>(
            '#worker-enrollment-root',
          )!,
          rootPath,
        );
      });
      await act(async () => {
        findButtonByText(portalRoot, 'Generate enrollment token')!.click();
      });

      expect(
        portalRoot.querySelector('[data-testid="enrollment-command-value"]'),
      ).toBeNull();
      expect(portalRoot.querySelector('[role="alert"]')?.textContent).toMatch(
        expectedError,
      );
    },
  );

  it.each(['"', '$', '%', '`'])(
    'shows invalidSettings instead of invalidEnrollmentToken when target origin contains %s for a Windows root',
    async (special) => {
      const client = createWorkerGatewayClient({
        fetch: vi.fn(async () => jsonResponse({})),
      });
      const createToken = vi
        .spyOn(client, 'createEnrollmentToken')
        .mockResolvedValue({
          pairingId: 'pair-origin',
          enrollmentToken: 'qw_enr_goodtoken123',
          gatewayOrigin: `https://gw.example.com/a${special}b`,
          displayName: 'WinBox',
          expiresAt: Date.now() + 60_000,
        });

      await renderWithShell(
        <WorkerPairingDialog
          open
          onOpenChange={() => {}}
          client={client}
          gatewayOrigin="https://gw.example.com"
        />,
      );
      await act(async () => {
        setInputValue(
          portalRoot.querySelector<HTMLInputElement>(
            '#worker-enrollment-root',
          )!,
          'C:\\Projects\\ok',
        );
      });
      await act(async () => {
        findButtonByText(portalRoot, 'Generate enrollment token')!.click();
      });

      expect(createToken).toHaveBeenCalledTimes(1);
      const alertText = portalRoot.querySelector('[role="alert"]')?.textContent;
      expect(alertText).toBe(COMPUTE_NODES_MESSAGES_EN.invalidSettings);
      expect(alertText).not.toBe(
        COMPUTE_NODES_MESSAGES_EN.invalidEnrollmentToken,
      );
      expect(
        portalRoot.querySelector('[data-testid="enrollment-command-value"]'),
      ).toBeNull();
    },
  );

  it('rejects Windows shell specials in the preflight origin before issuing a token', async () => {
    const client = createWorkerGatewayClient({
      fetch: vi.fn(async () => jsonResponse({})),
    });
    const createToken = vi.spyOn(client, 'createEnrollmentToken');

    await renderWithShell(
      <WorkerPairingDialog
        open
        onOpenChange={() => {}}
        client={client}
        gatewayOrigin="https://gw.example.com"
      />,
    );
    await act(async () => {
      setInputValue(
        portalRoot.querySelector<HTMLInputElement>('#worker-enrollment-root')!,
        'C:\\Projects\\ok',
      );
      setInputValue(
        portalRoot.querySelector<HTMLInputElement>(
          '#worker-enrollment-server',
        )!,
        'https://gw.example.com/$tenant',
      );
    });
    await act(async () => {
      findButtonByText(portalRoot, 'Generate enrollment token')!.click();
    });

    expect(createToken).not.toHaveBeenCalled();
    expect(portalRoot.querySelector('[role="alert"]')?.textContent).toBe(
      COMPUTE_NODES_MESSAGES_EN.invalidSettings,
    );
  });

  it('still shows invalidEnrollmentToken for an unsupported Windows token charset', async () => {
    const client = createWorkerGatewayClient({
      request: async (path: string) => {
        if (path === '/v1/personal-workers/enrollment-tokens') {
          return jsonResponse({
            pairingId: 'pair-tok',
            enrollmentToken: 'tok&calc',
            gatewayOrigin: 'https://gw.example.com',
            displayName: 'WinBox',
            expiresAt: Date.now() + 60_000,
          });
        }
        return jsonResponse({ node: null });
      },
    });

    await renderWithShell(
      <WorkerPairingDialog
        open
        onOpenChange={() => {}}
        client={client}
        gatewayOrigin="https://gw.example.com"
      />,
    );
    await act(async () => {
      setInputValue(
        portalRoot.querySelector<HTMLInputElement>('#worker-enrollment-root')!,
        'C:\\Projects\\ok',
      );
    });
    await act(async () => {
      findButtonByText(portalRoot, 'Generate enrollment token')!.click();
    });

    expect(portalRoot.querySelector('[role="alert"]')?.textContent).toBe(
      COMPUTE_NODES_MESSAGES_EN.invalidEnrollmentToken,
    );
  });

  it('localizes invalid enrollment responses in Chinese', async () => {
    const client = createWorkerGatewayClient({
      fetch: async () => jsonResponse({ enrollmentToken: 'bad\n' }),
    });
    await renderWithShell(
      <WorkerPairingDialog
        open
        onOpenChange={() => {}}
        client={client}
        gatewayOrigin="https://gw.example.com"
      />,
      'zh-CN',
    );
    await act(async () => {
      setInputValue(
        portalRoot.querySelector<HTMLInputElement>('#worker-enrollment-root')!,
        '/srv/app',
      );
    });
    await act(async () => {
      portalRoot
        .querySelector<HTMLButtonElement>('button[type="submit"]')!
        .click();
    });
    expect(portalRoot.querySelector('[role="alert"]')?.textContent).toContain(
      '注册令牌无效',
    );
  });

  it('renders localized Chinese loopback tunnel guidance in narrow layout and device-code tab', async () => {
    const client = createWorkerGatewayClient({
      fetch: vi.fn(async () => jsonResponse({})),
    });

    await renderWithShell(
      <WorkerPairingDialog
        open
        onOpenChange={() => {}}
        client={client}
        gatewayOrigin="http://localhost:8780"
      />,
      'zh-CN',
    );

    const guidance = portalRoot.querySelector(
      '[data-testid="loopback-tunnel-guidance"]',
    )!;
    expect(guidance.textContent).toContain('需要连接远端机器？');
    expect(guidance.textContent).toContain('端口 8780');
    expect(guidance.textContent).toContain('将 user@remote-host 替换');
    expect(findButtonByText(guidance, '复制 SSH 命令')).toBeDefined();

    const cmdEl = portalRoot.querySelector(
      '[data-testid="loopback-tunnel-command"]',
    )!;
    expect(cmdEl.textContent).toBe(
      'ssh -N -o ExitOnForwardFailure=yes -R "127.0.0.1:8780:127.0.0.1:8780" user@remote-host',
    );
    expect(cmdEl.className).toContain('break-all');
    expect(cmdEl.className).toContain('overflow-x-auto');

    // Device code tab also shows the loopback reverse-tunnel guidance.
    const deviceTab = Array.from(
      portalRoot.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ).find((tab) => tab.textContent?.trim() === '设备码配对')!;
    await act(async () => {
      deviceTab.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0 }),
      );
      deviceTab.click();
    });
    expect(
      portalRoot.querySelector('[data-testid="loopback-tunnel-command"]')
        ?.textContent,
    ).toBe(
      'ssh -N -o ExitOnForwardFailure=yes -R "127.0.0.1:8780:127.0.0.1:8780" user@remote-host',
    );
  });
});
