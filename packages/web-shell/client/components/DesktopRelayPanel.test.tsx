/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as relayClient from '../desktop-relay/desktop-relay-client';
import { I18nProvider, WEB_SHELL_LANGUAGES } from '../i18n';
import type { WebShellLanguage } from '../i18n';
import {
  DesktopRelayControl,
  DesktopRelayPanel,
  deriveDesktopRelayStatus,
  retainLiveDesktopRelayProbe,
  type DesktopRelayStatus,
} from './DesktopRelayControl';

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    baseUrl: 'https://devbox:4170/',
    capabilities: { features: ['client_mcp_over_ws'] },
  }),
  useConnection: () => ({ sessionId: 's1', workspaceCwd: '/tmp' }),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(status: DesktopRelayStatus, language: WebShellLanguage = 'en') {
  const handlers = {
    onConnect: vi.fn(),
    onDisconnect: vi.fn(),
    onCheckAgain: vi.fn(),
    onCopyCommand: vi.fn(),
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language={language}>
        <DesktopRelayPanel
          status={status}
          installCommand="npx -y @qwen-code/node-repl-mcp@0.1.7 desktop-relay install"
          copied={false}
          {...handlers}
        />
      </I18nProvider>,
    );
  });
  return handlers;
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

const text = () => container?.textContent ?? '';
const button = (label: string) =>
  Array.from(container?.querySelectorAll('button') ?? []).find(
    (candidate) => candidate.textContent?.trim() === label,
  );

// The control gates probing on a macOS desktop; jsdom's empty platform would
// otherwise trip the unsupported-platform blocker and never probe.
function stubMacDesktop(): void {
  vi.stubGlobal('navigator', {
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    platform: 'MacIntel',
    maxTouchPoints: 0,
    userAgentData: { platform: 'macOS', mobile: false },
  });
}

describe('DesktopRelayPanel', () => {
  it('shows the one-time setup command when the relay is not installed', () => {
    const handlers = mount({ phase: 'missing' });
    expect(text()).toContain('desktop-relay install');
    expect(text()).toContain('desktop-relay disconnect');
    act(() => button('Copy command')?.click());
    act(() => button('Check again')?.click());
    expect(handlers.onCopyCommand).toHaveBeenCalled();
    expect(handlers.onCheckAgain).toHaveBeenCalled();
    expect(button('Connect this computer')).toBeUndefined();
  });

  it('offers to connect when idle and to disconnect when connected', () => {
    const idle = mount({ phase: 'idle' });
    act(() => button('Connect this computer')?.click());
    expect(idle.onConnect).toHaveBeenCalled();
    expect(button('Disconnect')).toBeUndefined();
    act(() => root?.unmount());
    container?.remove();

    const connected = mount({ phase: 'connected' });
    expect(button('Connect this computer')).toBeUndefined();
    act(() => button('Disconnect')?.click());
    expect(connected.onDisconnect).toHaveBeenCalled();
  });

  it('points at the dialog while waiting for approval', () => {
    mount({ phase: 'awaiting-approval' });
    expect(text()).toContain('dialog that opened on this computer');
    expect(button('Connect this computer')).toBeUndefined();
  });

  it('explains how to grant browser local network access', () => {
    const handlers = mount({ phase: 'permission-required' });
    expect(text()).toContain('Allow local network access');
    act(() => button('Check again')?.click());
    expect(handlers.onCheckAgain).toHaveBeenCalled();
    expect(text()).not.toContain('desktop-relay install');
  });

  it('explains why the entry is unavailable', () => {
    mount({ phase: 'unavailable', blocker: 'unsupported-daemon' });
    expect(text()).toContain('QWEN_SERVE_CLIENT_MCP_OVER_WS=1');
  });

  it('explains a failed connection even when the relay provides no message', () => {
    mount({ phase: 'failed' });
    expect(container?.querySelector('[role="alert"]')?.textContent).toBe(
      'Could not reach the desktop relay on this computer.',
    );
    expect(button('Connect this computer')).toBeDefined();
  });

  it.each([
    ['zh-CN', '连接这台电脑'],
    ['zh-TW', '連線這臺電腦'],
  ] as const)('uses the current Web Shell language (%s)', (language, label) => {
    mount({ phase: 'idle' }, language);
    expect(button(label)).toBeDefined();
  });
});

describe('deriveDesktopRelayStatus', () => {
  const base = {
    blocker: undefined,
    sessionId: 's1',
    daemonUrl: 'https://devbox:4170/',
    awaitingApproval: false,
    error: undefined,
  };

  it.each([
    { blocker: 'workspace-ineligible' as const },
    { blocker: 'workspace-resolving' as const },
    { blocker: 'unsupported-daemon' as const },
    { blocker: 'unsupported-platform' as const },
    { sessionId: undefined },
    { daemonUrl: undefined },
  ])(
    'keeps revocation available when connecting is blocked: %j',
    (overrides) => {
      const status = deriveDesktopRelayStatus({
        ...base,
        ...overrides,
        probe: {
          kind: 'ready',
          version: '0.1.6',
          active: {
            sessionId: 's1',
            daemonUrl: base.daemonUrl,
            phase: 'connected',
          },
        },
      });
      const handlers = mount(status);
      expect(button('Connect this computer')).toBeUndefined();
      expect(button('Disconnect')).toBeDefined();
      act(() => button('Disconnect')?.click());
      expect(handlers.onDisconnect).toHaveBeenCalledOnce();
    },
  );

  it('prefers blockers, then a missing session, then a pending approval', () => {
    expect(
      deriveDesktopRelayStatus({
        ...base,
        blocker: 'insecure-context',
        probe: undefined,
      }),
    ).toEqual({ phase: 'unavailable', blocker: 'insecure-context' });
    expect(
      deriveDesktopRelayStatus({
        ...base,
        sessionId: undefined,
        probe: undefined,
      }),
    ).toEqual({ phase: 'needs-session' });
    expect(
      deriveDesktopRelayStatus({
        ...base,
        awaitingApproval: true,
        probe: undefined,
      }),
    ).toEqual({ phase: 'awaiting-approval' });
  });

  it('follows the relay for this session and flags one held by another', () => {
    const probe = (
      sessionId: string,
      phase: 'connected' | 'registering' | 'failed',
    ) => ({
      kind: 'ready' as const,
      version: '0.1.5',
      active: {
        sessionId,
        daemonUrl: 'https://devbox:4170',
        phase,
        message: 'why',
      },
    });
    expect(
      deriveDesktopRelayStatus({ ...base, probe: probe('s1', 'connected') }),
    ).toEqual({
      phase: 'connected',
    });
    expect(
      deriveDesktopRelayStatus({ ...base, probe: probe('s1', 'registering') }),
    ).toEqual({
      phase: 'connecting',
    });
    expect(
      deriveDesktopRelayStatus({ ...base, probe: probe('s1', 'failed') }),
    ).toEqual({
      phase: 'failed',
      message: 'why',
    });
    expect(
      deriveDesktopRelayStatus({ ...base, probe: probe('s2', 'connected') }),
    ).toEqual({
      phase: 'other-session',
    });
    expect(
      deriveDesktopRelayStatus({ ...base, probe: { kind: 'missing' } }),
    ).toEqual({
      phase: 'missing',
    });
    expect(
      deriveDesktopRelayStatus({
        ...base,
        probe: { kind: 'permission-required' },
      }),
    ).toEqual({ phase: 'permission-required' });
  });

  it.each(['s1', 's2'])(
    'shows errors and preserves revocation for live session %s',
    (sessionId) => {
      const status = deriveDesktopRelayStatus({
        ...base,
        error: 'connect refused',
        probe: {
          kind: 'ready',
          version: '0.1.5',
          active: {
            sessionId,
            daemonUrl: 'https://devbox:4170',
            phase: 'connected',
          },
        },
      });
      expect(status).toEqual({
        phase: 'failed',
        message: 'connect refused',
        canDisconnect: true,
      });
      mount(status);
      expect(container?.querySelector('[role="alert"]')?.textContent).toBe(
        'connect refused',
      );
      expect(button('Disconnect')).toBeDefined();
    },
  );
});

describe('retainLiveDesktopRelayProbe', () => {
  const live = {
    kind: 'ready' as const,
    version: '0.1.6',
    active: {
      sessionId: 's1',
      daemonUrl: 'https://devbox:4170/',
      phase: 'connected' as const,
    },
  };

  it.each([
    { kind: 'missing' as const },
    { kind: 'permission-required' as const },
  ])(
    'keeps a live revocation target across an inconclusive $kind probe',
    (next) => {
      expect(retainLiveDesktopRelayProbe(live, next)).toBe(live);
    },
  );

  it('accepts a conclusive ready probe that reports no active relay', () => {
    const idle = { kind: 'ready' as const, version: '0.1.6' };
    expect(retainLiveDesktopRelayProbe(live, idle)).toBe(idle);
  });

  it('keeps revocation available without claiming a connection after sustained probe failures', () => {
    const gone = { kind: 'missing' as const };
    expect(retainLiveDesktopRelayProbe(live, gone, 2)).toBe(live);
    const unknown = retainLiveDesktopRelayProbe(live, gone, 3);
    expect(unknown).toEqual({ kind: 'unknown' });
    expect(retainLiveDesktopRelayProbe(unknown, gone, 20)).toEqual(unknown);
    const handlers = mount(
      deriveDesktopRelayStatus({
        probe: unknown,
        sessionId: 's1',
        daemonUrl: live.active.daemonUrl,
        blocker: undefined,
        awaitingApproval: false,
        error: undefined,
      }),
    );
    expect(text()).toContain('Connection status unknown');
    expect(text()).toContain('desktop-relay disconnect');
    expect(text()).not.toContain('desktop-relay install');
    expect(button('Connect this computer')).toBeUndefined();
    act(() => button('Disconnect')?.click());
    expect(handlers.onDisconnect).toHaveBeenCalledOnce();
    const idle = { kind: 'ready' as const, version: '0.1.7' };
    expect(retainLiveDesktopRelayProbe(unknown, idle, 21)).toBe(idle);
  });
});

it('retains relay observation when its More trigger is removed and restored', async () => {
  vi.stubGlobal('isSecureContext', true);
  stubMacDesktop();
  const probe = vi.spyOn(relayClient, 'probeDesktopRelay').mockResolvedValue({
    kind: 'ready',
    version: '0.1.6',
    active: {
      sessionId: 's1',
      daemonUrl: 'https://devbox:4170/',
      phase: 'connected',
    },
  });
  const disconnect = vi.spyOn(relayClient, 'disconnectDesktopRelay');
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const slot = document.createElement('div');
  document.body.appendChild(slot);
  const render = (target: HTMLElement | null) =>
    root!.render(
      <I18nProvider language="en">
        <DesktopRelayControl triggerClassName="" portalContainer={target} />
      </I18nProvider>,
    );
  try {
    await act(async () => render(slot));
    expect(probe).not.toHaveBeenCalled();
    await act(async () =>
      slot.querySelector<HTMLButtonElement>('button')!.click(),
    );
    expect(
      document.querySelector('[data-web-shell-desktop-relay-panel]')
        ?.textContent,
    ).toContain('Connected');
    await act(async () => render(null));
    expect(slot.querySelector('button')).toBeNull();
    expect(
      document.querySelector('[data-web-shell-desktop-relay-panel]'),
    ).toBeNull();
    await act(async () => render(slot));
    expect(slot.querySelector('button span')).not.toBeNull();
    expect(disconnect).not.toHaveBeenCalled();
  } finally {
    act(() => root?.unmount());
    root = null;
    slot.remove();
    probe.mockRestore();
    disconnect.mockRestore();
    vi.unstubAllGlobals();
  }
});

it('falls back to English when the UI language has no relay dictionary', async () => {
  // A locale outside the shipped languages union: the provider is typed to
  // the known languages, but the runtime value is not checked, so the
  // missing-dictionary fallback arm has to run.
  const fr = 'fr' as unknown as WebShellLanguage;
  vi.stubGlobal('isSecureContext', true);
  stubMacDesktop();
  const probe = vi.spyOn(relayClient, 'probeDesktopRelay').mockResolvedValue({
    kind: 'missing',
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const slot = document.createElement('div');
  document.body.appendChild(slot);
  try {
    await act(async () => {
      root!.render(
        <I18nProvider language={fr}>
          <DesktopRelayControl triggerClassName="" portalContainer={slot} />
        </I18nProvider>,
      );
    });
    const trigger = slot.querySelector<HTMLButtonElement>('button');
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute('aria-label')).toBe('Use this computer');
    expect(trigger?.getAttribute('title')).toBe('Use this computer');
    await act(async () => trigger!.click());
    expect(
      document.querySelector('[data-web-shell-desktop-relay-panel]')
        ?.textContent,
    ).toContain('Relay not detected');
  } finally {
    act(() => root?.unmount());
    root = null;
    slot.remove();
    container?.remove();
    container = null;
    probe.mockRestore();
    vi.unstubAllGlobals();
  }
});

it('explains the macOS-only platform blocker without install or disconnect commands', () => {
  mount({ phase: 'unavailable', blocker: 'unsupported-platform' });
  expect(text()).toContain('macOS');
  expect(text()).not.toContain('desktop-relay install');
  expect(text()).not.toContain('desktop-relay disconnect');
  expect(button('Connect this computer')).toBeUndefined();
});

it('never probes the loopback relay on a non-mac platform', async () => {
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('navigator', {
    userAgent:
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    platform: 'Linux x86_64',
    maxTouchPoints: 0,
  });
  const probe = vi
    .spyOn(relayClient, 'probeDesktopRelay')
    .mockResolvedValue({ kind: 'missing' });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const slot = document.createElement('div');
  document.body.appendChild(slot);
  try {
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <DesktopRelayControl
            triggerClassName=""
            portalContainer={slot}
            showWhenIdle
          />
        </I18nProvider>,
      );
    });
    await act(async () =>
      slot.querySelector<HTMLButtonElement>('button')!.click(),
    );
    vi.stubGlobal('navigator', {
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      platform: 'MacIntel',
      maxTouchPoints: 0,
      userAgentData: { platform: 'macOS', mobile: false },
    });
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <DesktopRelayControl
            triggerClassName=""
            portalContainer={slot}
            showWhenIdle
          />
        </I18nProvider>,
      );
    });
    // The platform is a mount-time snapshot, not a fresh browser-global read
    // on every render: changing it now must not restart loopback probing.
    expect(probe).not.toHaveBeenCalled();
    expect(
      document.querySelector('[data-web-shell-desktop-relay-panel]')
        ?.textContent,
    ).toContain('macOS');
  } finally {
    act(() => root?.unmount());
    root = null;
    slot.remove();
    container?.remove();
    container = null;
    probe.mockRestore();
    vi.unstubAllGlobals();
  }
});

it('keeps insecure-context guidance actionable on a mac without probing on non-mac platforms', async () => {
  const scenarios: readonly {
    readonly mac: boolean;
    readonly probeExpected: boolean;
    readonly emptyUaData?: boolean;
  }[] = [
    { mac: true, probeExpected: true },
    { mac: false, probeExpected: false },
    { mac: false, probeExpected: false, emptyUaData: true },
  ];
  for (const scenario of scenarios) {
    vi.stubGlobal('isSecureContext', false);
    if (scenario.mac) stubMacDesktop();
    else {
      vi.stubGlobal('navigator', {
        userAgent: scenario.emptyUaData
          ? 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15'
          : 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        platform: 'Linux x86_64',
        maxTouchPoints: 0,
        ...(scenario.emptyUaData
          ? { userAgentData: { platform: '', mobile: false } }
          : {}),
      });
    }
    const probe = vi
      .spyOn(relayClient, 'probeDesktopRelay')
      .mockResolvedValue({ kind: 'missing' });
    const slot = document.createElement('div');
    document.body.appendChild(slot);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    try {
      await act(async () => {
        root!.render(
          <I18nProvider language="en">
            <DesktopRelayControl
              triggerClassName=""
              portalContainer={slot}
              showWhenIdle
            />
          </I18nProvider>,
        );
      });
      await act(async () =>
        slot.querySelector<HTMLButtonElement>('button')!.click(),
      );
      const panelText = document.querySelector(
        '[data-web-shell-desktop-relay-panel]',
      )?.textContent;
      if (scenario.mac) {
        expect(panelText).toContain('SSH');
        expect(panelText).not.toContain('only runs on a macOS desktop');
        expect(probe).toHaveBeenCalled();
      } else {
        expect(panelText).toContain('only runs on a macOS desktop');
        expect(panelText).not.toContain('SSH');
        expect(probe).not.toHaveBeenCalled();
      }
    } finally {
      act(() => root?.unmount());
      root = null;
      slot.remove();
      container?.remove();
      container = null;
      probe.mockRestore();
      vi.unstubAllGlobals();
    }
  }
});

it.each(WEB_SHELL_LANGUAGES)(
  'renders localized unsupported-platform copy without install steps in %s',
  (language) => {
    const enBlocker =
      'The desktop relay only runs on a macOS desktop. Use a Mac to connect this computer.';
    mount({ phase: 'unavailable', blocker: 'unsupported-platform' }, language);
    const rendered = text();
    expect(rendered).toContain('macOS');
    expect(rendered).toContain('Mac');
    expect(rendered).not.toContain('npx');
    expect(rendered).not.toContain('SSH');
    if (language === 'en') {
      expect(rendered).toContain(enBlocker);
    } else {
      expect(rendered).not.toContain(enBlocker);
    }
  },
);
