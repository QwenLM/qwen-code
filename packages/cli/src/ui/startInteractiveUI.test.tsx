// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 *
 * Pins the session-registry wiring in startInteractiveUI: registration
 * arguments, cleanup armed only on success, and failures swallowed.
 * Deleting the import or the registration block keeps every other test
 * green — without this file, interactive sessions could silently stop
 * appearing in `qwen sessions ps` (or never disappear from it).
 */

import { PassThrough } from 'node:stream';
import type { RenderOptions } from 'ink';
import { clearCiEnv } from '../test-utils/ci-env.js';
import {
  detectAndEnableKittyProtocol,
  disableKittyProtocol,
} from './utils/kittyProtocolDetector.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render as renderDom, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import type { Config } from '@qwen-code/qwen-code-core';
import { SettingScope, type LoadedSettings } from '../config/settings.js';
import type { InitializationResult } from '../core/initializer.js';

const registerSession = vi.hoisted(() => vi.fn());

/**
 * What `registerSession` reports for the interactive UI: the record
 * landed, in the one shared slot a single-session process owns.
 */
const REGISTERED = { registered: true, slot: 'shared' };
const registerCleanup = vi.hoisted(() => vi.fn());
const inkRender = vi.hoisted(() =>
  vi.fn<
    (element: ReactElement, options: RenderOptions) => { unmount: () => void }
  >(() => ({ unmount: vi.fn() })),
);
const lastPeerInboxFailure = vi.hoisted(() => ({ value: null as unknown }));
const observedPeerInboxFailure = vi.hoisted(() => ({
  value: null as unknown,
}));
const observedStartupWarnings = vi.hoisted(() => ({
  value: [] as string[],
}));

vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    registerSession: (...args: unknown[]) => registerSession(...args),
    getLastPeerInboxFailure: () => lastPeerInboxFailure.value,
  };
});

vi.mock('ink', () => ({
  render: inkRender,
  getFrameController: () => undefined,
}));

vi.mock('./AppContainer.js', async () => {
  const React = await import('react');
  const { usePeerInboxFailure } = await import(
    '../peerMessaging/PeerMessagingContext.js'
  );
  return {
    AppContainer: (props: { startupWarnings?: string[] }) => {
      observedPeerInboxFailure.value = usePeerInboxFailure();
      observedStartupWarnings.value = props.startupWarnings ?? [];
      return React.createElement('div');
    },
  };
});

vi.mock('./contexts/KeypressContext.js', async () => {
  const React = await import('react');
  return {
    KeypressProvider: ({ children }: { children: React.ReactNode }) =>
      React.createElement(React.Fragment, null, children),
  };
});

vi.mock('./contexts/SessionContext.js', async () => {
  const React = await import('react');
  return {
    SessionStatsProvider: ({ children }: { children: React.ReactNode }) =>
      React.createElement(React.Fragment, null, children),
  };
});

vi.mock('./contexts/VimModeContext.js', async () => {
  const React = await import('react');
  return {
    VimModeProvider: ({ children }: { children: React.ReactNode }) =>
      React.createElement(React.Fragment, null, children),
  };
});

vi.mock('./contexts/AgentViewContext.js', async () => {
  const React = await import('react');
  return {
    AgentViewProvider: ({ children }: { children: React.ReactNode }) =>
      React.createElement(React.Fragment, null, children),
  };
});

vi.mock('./contexts/BackgroundTaskViewContext.js', async () => {
  const React = await import('react');
  return {
    BackgroundTaskViewProvider: ({ children }: { children: React.ReactNode }) =>
      React.createElement(React.Fragment, null, children),
  };
});

vi.mock('./hooks/useKittyKeyboardProtocol.js', () => ({
  useKittyKeyboardProtocol: () => ({ enabled: false }),
}));

vi.mock('./components/shared/ErrorBoundary.js', async () => {
  const React = await import('react');
  return {
    ErrorBoundary: ({ children }: { children: React.ReactNode }) =>
      React.createElement(React.Fragment, null, children),
    consumeLastRenderError: () => null,
  };
});

vi.mock('../utils/cleanup.js', () => ({
  registerCleanup: (...args: unknown[]) => registerCleanup(...args),
  runExitCleanup: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../utils/version.js', () => ({
  getCliVersion: vi.fn(() => Promise.resolve('9.9.9')),
}));

vi.mock('../startup/startup-prefetch.js', () => ({
  startPostRenderPrefetches: vi.fn(),
}));

vi.mock('../utils/earlyInputCapture.js', () => ({
  stopAndGetCapturedInput: vi.fn(() => ''),
}));

const peerMessagingStart = vi.hoisted(() => vi.fn());

vi.mock('../peerMessaging/peer-messaging.js', () => ({
  PeerMessaging: {
    start: (...args: unknown[]) => peerMessagingStart(...args),
  },
}));

const { startInteractiveUI } = await import('./startInteractiveUI.js');

type TestConfig = Config & {
  trackSessionRegistration: ReturnType<typeof vi.fn>;
  unregisterSessionRegistry: ReturnType<typeof vi.fn>;
  whenSessionRegistered: ReturnType<typeof vi.fn>;
  updateSessionRegistryIpcPath: ReturnType<typeof vi.fn>;
};

// The gate reads the two session-level suppressions off the Config, so the
// double models them. Neither is in force unless a case says so: the
// settings argument these suites pass is what the gate otherwise defers to.
function makeConfig(
  suppression: { isSafeMode?: boolean; getBareMode?: boolean } = {},
): TestConfig {
  const trackSessionRegistration = vi.fn((registration: Promise<unknown>) => {
    void registration.catch(() => undefined);
  });
  return {
    getSessionId: () => 'session-123',
    getTargetDir: () => '/work/app',
    getScreenReader: () => false,
    getChatRecordingService: () => undefined,
    isTelemetryInitializationDeferred: () => false,
    getApprovalMode: () => 'default',
    isSafeMode: () => suppression.isSafeMode === true,
    getBareMode: () => suppression.getBareMode === true,
    trackSessionRegistration,
    whenSessionRegistered: vi.fn().mockResolvedValue(true),
    updateSessionRegistryIpcPath: vi.fn().mockResolvedValue(undefined),
    unregisterSessionRegistry: vi.fn().mockResolvedValue(undefined),
  } as unknown as TestConfig;
}

// Messaging is on by default, and on it adds its own teardown entry; these
// suites count the registry pair alone, so they turn it off explicitly.
// The cross-session suite below is where "unset" is exercised.
const settings = {
  merged: {
    ui: { hideWindowTitle: true },
    agents: { crossSessionMessaging: false },
  },
} as unknown as LoadedSettings;

const settingsWithoutTheKey = {
  merged: { ui: { hideWindowTitle: true } },
} as unknown as LoadedSettings;

const initializationResult = {
  authError: null,
  themeError: null,
  shouldOpenAuthDialog: false,
  memoryFileCount: 0,
} as InitializationResult;

function start(
  config: Config = makeConfig(),
  used: LoadedSettings = settings,
  startupWarnings: string[] = [],
) {
  return startInteractiveUI(
    config,
    used,
    startupWarnings,
    '/work/app',
    initializationResult,
  );
}

it('pops Kitty flags on each screen before returning control to the shell', async () => {
  const { render } = await vi.importActual<typeof import('ink')>('ink');
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: true,
    setRawMode: vi.fn(),
  });
  const stdout = Object.assign(new PassThrough(), {
    isTTY: true,
    columns: 80,
    rows: 24,
  });
  const restoreCi = clearCiEnv();
  const listeners = new Set(process.listeners('exit'));
  try {
    vi.stubEnv('TERM', 'xterm-256color');
    vi.spyOn(process, 'stdin', 'get').mockReturnValue(
      stdin as unknown as typeof process.stdin,
    );
    vi.spyOn(process, 'stdout', 'get').mockReturnValue(
      stdout as unknown as typeof process.stdout,
    );
    const detection = detectAndEnableKittyProtocol();
    stdin.write('\x1b[?3u\x1b[?62;c');
    expect(await detection).toBe(true);

    registerSession.mockResolvedValue(REGISTERED);
    // Exercise Ink's real screen switches without mounting the application.
    inkRender.mockImplementationOnce(
      (_: ReactElement, options: RenderOptions) =>
        render(null, { ...options, interactive: true, patchConsole: false }),
    );
    const unmount = await start();
    const listenersAtExit = process.listeners('exit');
    expect(listenersAtExit).toContain(unmount);
    expect(listenersAtExit.indexOf(unmount!)).toBeLessThan(
      listenersAtExit.indexOf(disableKittyProtocol),
    );
    const cleanup = registerCleanup.mock.calls[0][0] as () => Promise<void>;
    await cleanup();
    await cleanup();
    expect(process.listeners('exit')).not.toContain(unmount);
    const output = String(stdout.read());
    expect(output).toContain('\x1b[?1049l\x1b[?25h');
    const sequences = output
      .split('\x1b')
      .filter((part) => /^\[(?:>1u|<u|\?1049[hl])/.test(part));
    expect(sequences).toEqual([
      '[>1u',
      '[?1049h',
      '[>1u',
      '[<u',
      '[?1049l',
      '[<u',
    ]);
  } finally {
    for (const listener of process.listeners('exit')) {
      if (!listeners.has(listener)) process.off('exit', listener);
    }
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    restoreCi();
  }
});

describe('startInteractiveUI session registration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('uses the alternate screen without Kitty hooks when the protocol is disabled', async () => {
    const restoreCi = clearCiEnv();
    vi.stubEnv('TERM', 'xterm-256color');
    const stdout = Object.assign(new PassThrough(), { isTTY: true });
    const output = vi
      .spyOn(process, 'stdout', 'get')
      .mockReturnValue(stdout as unknown as typeof process.stdout);
    try {
      registerSession.mockResolvedValue(REGISTERED);
      const listeners = process.listeners('exit');
      const unmount = await start();
      const options = inkRender.mock.calls[0][1];
      expect(options.alternateScreen).toBe(true);
      expect(options).not.toHaveProperty('kittyKeyboard.mode');
      expect(unmount).toBeUndefined();
      expect(process.listeners('exit')).toEqual(listeners);
      await registerCleanup.mock.calls[0][0]();
      expect(inkRender.mock.results[0].value.unmount).toHaveBeenCalledOnce();
    } finally {
      output.mockRestore();
      vi.unstubAllEnvs();
      restoreCi();
    }
  });

  it('registers the session with its id, target dir, CLI version, and kind', async () => {
    registerSession.mockResolvedValue(REGISTERED);
    const config = makeConfig();

    await start(config);

    // `kind` is stated rather than left to the default: this is the one
    // registrant a listing describes as someone sitting at a terminal,
    // and it is the only place that claim is made.
    expect(registerSession).toHaveBeenCalledWith({
      sessionId: 'session-123',
      cwd: '/work/app',
      qwenVersion: '9.9.9',
      kind: 'tui',
    });
    expect(config.trackSessionRegistration).toHaveBeenCalledTimes(1);
    await expect(
      config.trackSessionRegistration.mock.calls[0]?.[0],
    ).resolves.toEqual(REGISTERED);
  });

  it('publishes storage.getProjectRoot() as projectRoot when distinct from cwd', async () => {
    registerSession.mockResolvedValue(REGISTERED);
    const config = Object.assign(makeConfig(), {
      storage: { getProjectRoot: () => '/work/main-repo' },
    });

    await start(config);

    expect(registerSession).toHaveBeenCalledWith({
      sessionId: 'session-123',
      cwd: '/work/app',
      projectRoot: '/work/main-repo',
      qwenVersion: '9.9.9',
      kind: 'tui',
    });
  });

  it('arms teardown before serialized registry cleanup', async () => {
    registerSession.mockResolvedValue(REGISTERED);
    const config = makeConfig();
    await start(config);

    expect(registerCleanup).toHaveBeenCalledTimes(2);
    const armUnregister = registerCleanup.mock
      .calls[1]?.[0] as () => Promise<void> | void;
    await armUnregister();
    expect(config.unregisterSessionRegistry).toHaveBeenCalledTimes(1);
  });

  it('does not await a stalled registration before returning startup', async () => {
    registerSession.mockReturnValue(new Promise(() => undefined));
    const config = makeConfig();

    const result = await Promise.race([
      start(config).then(() => 'started'),
      new Promise<string>((resolve) =>
        setTimeout(() => resolve('timed-out'), 50),
      ),
    ]);

    expect(result).toBe('started');
    expect(registerCleanup).toHaveBeenCalledTimes(2);
  });

  it('tracks a registration rejection without aborting startup', async () => {
    registerSession.mockRejectedValue(new Error('read-only home'));
    const config = makeConfig();

    await expect(start(config)).resolves.toBeUndefined();
    expect(config.trackSessionRegistration).toHaveBeenCalledTimes(1);
  });
});

describe('startInteractiveUI cross-session messaging', () => {
  // Turned on by hand: the user scope wrote it, so the merged value is
  // true and the opt-in reader sees it too.
  const enabledSettings = {
    merged: {
      ui: { hideWindowTitle: true },
      agents: { crossSessionMessaging: true },
    },
    user: { settings: { agents: { crossSessionMessaging: true } } },
  } as unknown as LoadedSettings;

  beforeEach(() => {
    vi.clearAllMocks();
    lastPeerInboxFailure.value = null;
    observedPeerInboxFailure.value = null;
    registerSession.mockResolvedValue(REGISTERED);
    peerMessagingStart.mockResolvedValue({
      close: vi.fn().mockResolvedValue(undefined),
    });
  });

  it('wires the session-id pin and the misaddressed self-heal', async () => {
    // The only production wiring of either: the gate reads getSessionId to
    // judge a frame's pin, and answers a misaddressed one by reasserting
    // the registry record. Asserting PeerMessaging.start was called says
    // nothing about the two callbacks, so either could be dropped without
    // a test noticing.
    const reassertSessionRegistryRecord = vi.fn().mockResolvedValue(undefined);
    const config = Object.assign(makeConfig(), {
      reassertSessionRegistryRecord,
    });

    await start(config, enabledSettings);
    await vi.waitFor(() => expect(peerMessagingStart).toHaveBeenCalled());

    const options = peerMessagingStart.mock.calls[0]?.[0] as {
      getSessionId: () => string;
      reassertSessionRecord: () => Promise<void>;
    };
    expect(options.getSessionId()).toBe('session-123');
    await options.reassertSessionRecord();
    expect(reassertSessionRegistryRecord).toHaveBeenCalledTimes(1);
  });

  it('wires the hold lifetime setting into the gate', async () => {
    // The only production wiring of the setting. Dropping the property
    // type-checks -- it is optional -- and the gate then falls into its
    // `undefined` -> default branch, so a user who sets `never` (the
    // documented escape hatch) or `1m` silently gets five minutes and
    // messages dropped on a schedule they cannot change.
    const settingsWith = (crossSessionHeldExpiry: string) =>
      ({
        merged: {
          ui: { hideWindowTitle: true },
          agents: { crossSessionMessaging: true, crossSessionHeldExpiry },
        },
      }) as unknown as LoadedSettings;

    await start(makeConfig(), settingsWith('1m'));
    await vi.waitFor(() => expect(peerMessagingStart).toHaveBeenCalled());
    const minute = peerMessagingStart.mock.calls[0]?.[0] as {
      getHeldExpiryMs: () => number | null;
    };
    expect(minute.getHeldExpiryMs()).toBe(60_000);

    vi.clearAllMocks();
    peerMessagingStart.mockResolvedValue({
      close: vi.fn().mockResolvedValue(undefined),
    });

    await start(makeConfig(), settingsWith('never'));
    await vi.waitFor(() => expect(peerMessagingStart).toHaveBeenCalled());
    const never = peerMessagingStart.mock.calls[0]?.[0] as {
      getHeldExpiryMs: () => number | null;
    };
    expect(never.getHeldExpiryMs()).toBeNull();
  });

  it('wires the effective inbound-policy scope into the gate', async () => {
    const settings = {
      merged: {
        ui: { hideWindowTitle: true },
        agents: {
          crossSessionMessaging: true,
          crossSessionInbound: 'hold',
        },
      },
      isTrusted: true,
      workspaceSettingsActive: true,
      forScope: (scope: SettingScope) => ({
        settings:
          scope === SettingScope.Workspace
            ? { agents: { crossSessionInbound: 'hold' } }
            : {},
      }),
    } as unknown as LoadedSettings;

    await start(makeConfig(), settings);
    await vi.waitFor(() => expect(peerMessagingStart).toHaveBeenCalled());
    const options = peerMessagingStart.mock.calls[0]?.[0] as {
      getPolicyScope: () => string | undefined;
    };
    expect(options.getPolicyScope()).toBe('workspace');
  });

  it('forwards the inbox token, not only the address, into the record', async () => {
    // Regressing this callback to `(ipcPath) => …(ipcPath)` type-checks —
    // fewer parameters is assignable — and every record would then
    // advertise an address with no token: peers resolve it, fail to
    // authenticate, and every send is dropped while still reporting 'sent'.
    const config = makeConfig();

    await start(config, enabledSettings);
    await vi.waitFor(() => expect(peerMessagingStart).toHaveBeenCalled());

    const options = peerMessagingStart.mock.calls[0]?.[0] as {
      updateSessionRegistryIpcPath: (
        ipcPath: string | undefined,
        ipcToken?: string,
      ) => Promise<void>;
    };
    await options.updateSessionRegistryIpcPath('/run/self.sock', 'tok-abc');
    expect(config.updateSessionRegistryIpcPath).toHaveBeenCalledWith(
      '/run/self.sock',
      'tok-abc',
    );
  });

  it('reads the session id live, so /clear moves the pin with the session', async () => {
    // `startNewSession` reassigns Config's session id in place, so /clear,
    // /new and /resume all leave the same Config answering with a new id.
    // A callback that captured the id at startup would keep judging frames
    // against the session the user just left: envelopes addressed to the
    // successor read as misaddressed, and stale ones aimed at the dead id
    // are admitted. Asserting a single call cannot tell the two wirings
    // apart — only a second call after the id moves can.
    let sessionId = 'session-before-clear';
    const config = Object.assign(makeConfig(), {
      getSessionId: () => sessionId,
      reassertSessionRegistryRecord: vi.fn().mockResolvedValue(undefined),
    });

    await start(config, enabledSettings);
    await vi.waitFor(() => expect(peerMessagingStart).toHaveBeenCalled());

    const options = peerMessagingStart.mock.calls[0]?.[0] as {
      getSessionId: () => string;
    };
    expect(options.getSessionId()).toBe('session-before-clear');

    sessionId = 'session-after-clear';
    expect(options.getSessionId()).toBe('session-after-clear');
  });

  it('does not bind an inbox when the setting is off', async () => {
    const config = makeConfig();

    await start(config);
    await vi.waitFor(() =>
      expect(config.trackSessionRegistration).toHaveBeenCalled(),
    );

    expect(config.whenSessionRegistered).not.toHaveBeenCalled();
    expect(peerMessagingStart).not.toHaveBeenCalled();
    // No inbox, no extra teardown: the registry pair is still all there is.
    expect(registerCleanup).toHaveBeenCalledTimes(2);
  });

  it('binds an inbox when nothing set the key: on is the default', async () => {
    // Merged settings carry only what a scope wrote, so the schema default
    // never reaches this code as a value. An unset key has to mean on here,
    // or the default would be on in the docs and off in practice.
    const config = makeConfig();

    await start(config, settingsWithoutTheKey);

    await vi.waitFor(() => expect(peerMessagingStart).toHaveBeenCalledTimes(1));
  });

  it('waits for registration to be queued before binding', async () => {
    // The inbox advertises itself by patching the session's registry
    // record, and a patch against a record that does not exist yet is
    // dropped silently. Binding before registration is queued would
    // therefore leave the session unreachable with no error anywhere.
    const config = makeConfig();
    let trackedFirst = false;
    config.whenSessionRegistered.mockImplementation(async () => {
      trackedFirst = config.trackSessionRegistration.mock.calls.length > 0;
      return true;
    });

    await start(config, enabledSettings);
    await vi.waitFor(() => expect(peerMessagingStart).toHaveBeenCalledTimes(1));

    expect(trackedFirst).toBe(true);
  });

  it('skips the inbox when the session never registered', async () => {
    const config = makeConfig();
    config.whenSessionRegistered.mockResolvedValue(false);

    await start(config, enabledSettings);
    await vi.waitFor(() =>
      expect(config.whenSessionRegistered).toHaveBeenCalled(),
    );

    expect(peerMessagingStart).not.toHaveBeenCalled();
  });

  it('provides the recorded bind failure when inbox startup fails', async () => {
    const failure = {
      cause: 'permission',
      socketPath: '/run/user/1000/qwen-socks/1.sock',
      detail: 'EACCES',
      hint: 'Choose a directory you own.',
      attempts: 3,
    };
    lastPeerInboxFailure.value = failure;
    peerMessagingStart.mockResolvedValue(null);

    await start(makeConfig(), enabledSettings);
    await vi.waitFor(() => expect(peerMessagingStart).toHaveBeenCalled());
    const appTree = inkRender.mock.calls[0]?.[0] as ReactElement;
    const mounted = renderDom(appTree);
    try {
      await waitFor(() =>
        expect(observedPeerInboxFailure.value).toEqual(failure),
      );
    } finally {
      mounted.unmount();
    }
  });

  async function observeFailureAfterStart(
    used: LoadedSettings,
  ): Promise<unknown> {
    await start(makeConfig(), used);
    await vi.waitFor(() => expect(peerMessagingStart).toHaveBeenCalled());
    const appTree = inkRender.mock.calls[0]?.[0] as ReactElement;
    const mounted = renderDom(appTree);
    try {
      // Give the provider a turn to publish whatever it decided to.
      await new Promise((resolve) => setTimeout(resolve, 20));
      return observedPeerInboxFailure.value;
    } finally {
      mounted.unmount();
    }
  }

  const unsupportedPlatform = {
    cause: 'unsupported_platform',
    socketPath: 'C:\\Users\\me\\qwen-socks\\1.sock',
    detail: 'automatic peer inbox paths are not supported on Windows',
    hint: 'Disable cross-session messaging for this session.',
    attempts: 1,
  };

  it('keeps an unsupported platform quiet when nothing set the key', async () => {
    // On by default means every user of a platform without a transport
    // would otherwise be greeted with a failure about a feature they
    // never asked for.
    lastPeerInboxFailure.value = unsupportedPlatform;
    peerMessagingStart.mockResolvedValue(null);

    expect(await observeFailureAfterStart(settingsWithoutTheKey)).toBeNull();
  });

  it('says an unsupported platform to a user who turned the switch on', async () => {
    lastPeerInboxFailure.value = unsupportedPlatform;
    peerMessagingStart.mockResolvedValue(null);

    expect(await observeFailureAfterStart(enabledSettings)).toEqual(
      unsupportedPlatform,
    );
  });

  it('keeps an unsupported platform quiet when only an operator default turned the switch on', async () => {
    // The merged value is true, but nobody at this session wrote it: a
    // fleet's system-defaults file is not an opt-in by hand.
    lastPeerInboxFailure.value = unsupportedPlatform;
    peerMessagingStart.mockResolvedValue(null);
    const operatorOn = {
      merged: {
        ui: { hideWindowTitle: true },
        agents: { crossSessionMessaging: true },
      },
      systemDefaults: {
        settings: { agents: { crossSessionMessaging: true } },
      },
    } as unknown as LoadedSettings;

    expect(await observeFailureAfterStart(operatorOn)).toBeNull();
  });

  it('says a real bind failure even when nothing set the key', async () => {
    // Unreachable is unreachable whoever asked for the inbox: this line
    // is the only place the user learns their session cannot be messaged.
    const failure = {
      cause: 'permission',
      socketPath: '/run/user/1000/qwen-socks/1.sock',
      detail: 'EACCES',
      hint: 'Choose a directory you own.',
      attempts: 3,
    };
    lastPeerInboxFailure.value = failure;
    peerMessagingStart.mockResolvedValue(null);

    expect(await observeFailureAfterStart(settingsWithoutTheKey)).toEqual(
      failure,
    );
  });

  it('closes the inbox from exit cleanup', async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    peerMessagingStart.mockResolvedValue({ close });
    const config = makeConfig();

    await start(config, enabledSettings);
    await vi.waitFor(() => expect(peerMessagingStart).toHaveBeenCalled());

    expect(registerCleanup).toHaveBeenCalledTimes(3);
    const closeInbox = registerCleanup.mock
      .calls[1]?.[0] as () => Promise<void> | void;
    await closeInbox();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('does not start an inbox after exit cleanup begins', async () => {
    let finishRegistration!: (registered: boolean) => void;
    const config = makeConfig();
    config.whenSessionRegistered.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          finishRegistration = resolve;
        }),
    );

    await start(config, enabledSettings);
    await vi.waitFor(() =>
      expect(config.whenSessionRegistered).toHaveBeenCalled(),
    );

    const closeInbox = registerCleanup.mock
      .calls[1]?.[0] as () => Promise<void> | void;
    const cleanup = Promise.resolve(closeInbox());
    finishRegistration(true);
    await cleanup;

    expect(peerMessagingStart).not.toHaveBeenCalled();
  });

  // Both suppressions rather than one: a gate answering only for safe mode
  // would leave `--bare` binding an inbox and publishing its socket path, in
  // the mode documented as skipping implicit startup work.
  it.each([
    ['safe mode', { isSafeMode: true }],
    ['bare mode', { getBareMode: true }],
  ])(
    'does not bind when the session runs in %s whatever the setting says',
    async (_label, suppression) => {
      const config = makeConfig(suppression);

      await start(config, enabledSettings);

      expect(config.whenSessionRegistered).not.toHaveBeenCalled();
      expect(peerMessagingStart).not.toHaveBeenCalled();
    },
  );

  it('does not explain a bind failure for an inbox a suppressed session never asked for', async () => {
    // The null a suppressed session publishes is deliberate, not a failure.
    // Gating this branch on the setting alone would hand the user a cause
    // that never happened — the same invented-cause defect `/peers` had,
    // one file over. A leftover failure from an earlier bind is what makes
    // that reachable rather than theoretical.
    lastPeerInboxFailure.value = {
      cause: 'permission',
      socketPath: '/run/user/1000/qwen-socks/1.sock',
      detail: 'EACCES',
      hint: 'Choose a directory you own.',
      attempts: 3,
    };
    const config = makeConfig({ isSafeMode: true });

    await start(config, enabledSettings);
    await vi.waitFor(() =>
      expect(config.trackSessionRegistration).toHaveBeenCalled(),
    );
    const appTree = inkRender.mock.calls[0]?.[0] as ReactElement;
    const mounted = renderDom(appTree);
    try {
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(observedPeerInboxFailure.value).toBeNull();
    } finally {
      mounted.unmount();
    }
  });

  it('adds an actionable startup warning on Windows when Node lacks VT mouse input support', async () => {
    const platformSpy = vi
      .spyOn(process, 'platform', 'get')
      .mockReturnValue('win32');
    const versionsSpy = vi.spyOn(process, 'versions', 'get').mockReturnValue({
      ...process.versions,
      node: '20.18.1',
      bun: undefined,
    });
    const originalIsTTY = Object.getOwnPropertyDescriptor(
      process.stdout,
      'isTTY',
    );
    Object.defineProperty(process.stdout, 'isTTY', {
      value: true,
      configurable: true,
    });
    const config = makeConfig({ isSafeMode: true });
    const callerWarnings = ['existing warning'];

    try {
      await start(config, enabledSettings, callerWarnings);
      const appTree = inkRender.mock.calls[0]?.[0] as ReactElement;
      const mounted = renderDom(appTree);
      try {
        expect(callerWarnings).toEqual(['existing warning']);
        expect(observedStartupWarnings.value).toHaveLength(2);
        expect(observedStartupWarnings.value[0]).toBe('existing warning');
        expect(observedStartupWarnings.value[1]).toContain(
          'ENABLE_VIRTUAL_TERMINAL_INPUT',
        );
        expect(observedStartupWarnings.value[1]).toContain('>=22.17.0');
      } finally {
        mounted.unmount();
      }
    } finally {
      platformSpy.mockRestore();
      versionsSpy.mockRestore();
      if (originalIsTTY) {
        Object.defineProperty(process.stdout, 'isTTY', originalIsTTY);
      } else {
        delete (process.stdout as { isTTY?: boolean }).isTTY;
      }
    }
  });

  it('omits the Windows VT mouse warning when ui.mouseTracking is explicitly false', async () => {
    const platformSpy = vi
      .spyOn(process, 'platform', 'get')
      .mockReturnValue('win32');
    const versionsSpy = vi.spyOn(process, 'versions', 'get').mockReturnValue({
      ...process.versions,
      node: '20.18.1',
      bun: undefined,
    });
    const originalIsTTY = Object.getOwnPropertyDescriptor(
      process.stdout,
      'isTTY',
    );
    Object.defineProperty(process.stdout, 'isTTY', {
      value: true,
      configurable: true,
    });
    const config = makeConfig({ isSafeMode: true });
    const mouseDisabledSettings = {
      ...enabledSettings,
      merged: {
        ...enabledSettings.merged,
        ui: { mouseTracking: false },
      },
    } as unknown as LoadedSettings;

    try {
      await start(config, mouseDisabledSettings, []);
      const appTree = inkRender.mock.calls[0]?.[0] as ReactElement;
      const mounted = renderDom(appTree);
      try {
        expect(observedStartupWarnings.value).toEqual([]);
      } finally {
        mounted.unmount();
      }
    } finally {
      platformSpy.mockRestore();
      versionsSpy.mockRestore();
      if (originalIsTTY) {
        Object.defineProperty(process.stdout, 'isTTY', originalIsTTY);
      } else {
        delete (process.stdout as { isTTY?: boolean }).isTTY;
      }
    }
  });

  it('enables incremental rendering for interactive TTYs and disables it for screen readers', async () => {
    await start(makeConfig(), settings);
    expect(inkRender.mock.calls[0]?.[1]).toMatchObject({
      incrementalRendering: true,
    });

    vi.clearAllMocks();
    const srConfig = Object.assign(makeConfig(), {
      getScreenReader: () => true,
    });
    await start(srConfig, settings);
    expect(inkRender.mock.calls[0]?.[1]).toMatchObject({
      incrementalRendering: false,
    });
  });
});
