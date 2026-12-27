// @vitest-environment jsdom

import { webcrypto } from 'node:crypto';
import { act, useContext } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  BrowserTurnNotifications,
  BROWSER_NOTIFICATIONS_STORAGE_KEY,
  useBrowserNotificationSettings,
  type WebShellBrowserNotificationDiagnostic as Diagnostic,
} from './browser-turn-notifications';
import {
  TurnNotificationContext,
  withoutNotificationTarget,
  type TurnNotificationObserver,
} from './daemon/session/turn-notification-context';

const scope = 'https://private.example/workspace';
const target = {
  sessionId: 'split',
  sessionContext: { kind: 'workspace' as const, cwd: '/private' },
};
const events: Diagnostic[] = [];
const results = () => events.map((event) => event.result);
let observer: TurnNotificationObserver;
let settings: NonNullable<ReturnType<typeof useBrowserNotificationSettings>>;
let root: Root;
const created = vi.fn();
class BrowserNotification {
  static permission: NotificationPermission = 'granted';
  static requestPermission = vi.fn();
  onshow?: () => void;
  onclick?: () => void;
  onerror?: () => void;
  close = vi.fn();
  constructor(_title: string, options: NotificationOptions) {
    created(this, options.tag);
  }
}

function Probe() {
  observer = useContext(TurnNotificationContext)!;
  settings = useBrowserNotificationSettings()!;
  return null;
}

function render(onDiagnostic?: (event: Diagnostic) => void) {
  act(() =>
    root.render(
      <BrowserTurnNotifications
        language="en"
        options={{ defaultEnabled: true, onDiagnostic }}
      >
        <Probe />
      </BrowserTurnNotifications>,
    ),
  );
}

function mount(
  onDiagnostic: (event: Diagnostic) => void = (e) => events.push(e),
) {
  root = createRoot(document.createElement('div'));
  render(onDiagnostic);
  observer.retain(scope);
}

function terminal(
  promptId = 'prompt',
  stopReason = 'end_turn',
  replay = false,
) {
  observer.observe(
    scope,
    'split',
    {
      type: 'turn_complete',
      data: { sessionId: 'split', promptId, stopReason },
    },
    replay,
    {
      target,
      sessionTitle: 'private title',
      promptText: 'private prompt',
      responseText: 'private answer',
    },
  );
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('crypto', webcrypto);
  vi.stubGlobal('navigator', { locks: undefined });
  vi.stubGlobal('Notification', BrowserNotification);
  BrowserNotification.permission = 'granted';
  BrowserNotification.requestPermission.mockReset();
  vi.spyOn(document, 'hasFocus').mockReturnValue(false);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.spyOn(window, 'focus').mockImplementation(() => {});
  created.mockReset();
  events.length = 0;
});

afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('emits a bounded creation, browser acknowledgement and click for one accepted terminal', async () => {
  mount();
  terminal('old', 'end_turn', true);
  terminal();
  terminal();
  await vi.waitFor(() => expect(created).toHaveBeenCalledOnce());
  const [notification, tag] = created.mock.calls[0]!;
  expect(events).toEqual([
    {
      kind: 'delivery',
      sessionId: 'split',
      promptId: 'prompt',
      outcome: 'completed',
      result: 'created',
      tagHash: tag.split(':')[1].slice(0, 16),
      visible: true,
      focused: false,
      enabled: true,
      permission: 'granted',
    },
  ]);
  notification.onshow();
  notification.onshow();
  notification.onclick();
  expect(results()).toEqual(['created', 'browser_show', 'click']);
  expect(notification.close).toHaveBeenCalledOnce();
  expect(JSON.stringify(events)).not.toContain('private');
});

it('stops reporting old browser events when a host detaches its callback', async () => {
  const first = (event: Diagnostic) => events.push(event);
  mount(first);
  terminal();
  await vi.waitFor(() => expect(results()).toEqual(['created']));
  const [notification] = created.mock.calls[0]!;
  render();
  notification.onshow();
  render(first);
  notification.onclick();
  expect(results()).toEqual(['created']);
  expect(notification.close).toHaveBeenCalledOnce();
  terminal('second');
  await vi.waitFor(() => expect(created).toHaveBeenCalledTimes(2));
  const next = vi.fn();
  render(next);
  created.mock.calls[1]![0].onshow();
  expect(results()).toEqual(['created', 'created']);
  expect(next).not.toHaveBeenCalled();
  terminal('next');
  await vi.waitFor(() => expect(next).toHaveBeenCalledOnce());
});

it('keeps unexpected paths and oversized IDs out of diagnostics', () => {
  mount();
  vi.mocked(document.hasFocus).mockReturnValue(true);
  terminal('https://private.example/prompt');
  terminal('p'.repeat(161));
  expect(results()).toEqual(['foreground', 'foreground']);
  for (const event of events) {
    expect(event).toMatchObject({ sessionId: 'split', promptId: undefined });
  }
});

it('rechecks the preference, permission, focus and cancellation without reporting storage sync', () => {
  mount();
  act(() => window.dispatchEvent(new Event('focus')));
  vi.mocked(document.hasFocus).mockReturnValue(true);
  terminal('fg');
  BrowserNotification.permission = 'denied';
  terminal('revoked');
  window.localStorage.setItem(BROWSER_NOTIFICATIONS_STORAGE_KEY, 'false');
  act(() =>
    window.dispatchEvent(
      new StorageEvent('storage', { key: BROWSER_NOTIFICATIONS_STORAGE_KEY }),
    ),
  );
  terminal('off');
  terminal('cancel', 'cancelled');
  expect(results()).toEqual([
    'foreground',
    'not_granted',
    'disabled',
    'cancelled',
  ]);
  expect(events[1]).toMatchObject({ enabled: true, permission: 'denied' });
  expect(created).not.toHaveBeenCalled();
});

it('reports the final decision after waiting for a lock', async () => {
  vi.stubGlobal('navigator', {
    locks: {
      request: (_name: string, run: () => void) => {
        vi.mocked(document.hasFocus).mockReturnValue(true);
        run();
      },
    },
  });
  mount();
  terminal();
  await vi.waitFor(() => expect(results()).toEqual(['foreground']));
  expect(created).not.toHaveBeenCalled();
});

it('identifies a claim from another page and keeps its hashed tag', async () => {
  vi.stubGlobal('navigator', {
    locks: { request: (_name: string, run: () => void) => run() },
  });
  mount();
  terminal();
  await vi.waitFor(() => expect(created).toHaveBeenCalledOnce());
  act(() => root.unmount());
  mount();
  terminal();
  await vi.waitFor(() => expect(results()).toEqual(['created', 'duplicate']));
  expect(events[1]).toEqual({ ...events[0], result: 'duplicate' });
  expect(created).toHaveBeenCalledOnce();
});

it('does not disclose the request, scope or remote session behind an action reminder', async () => {
  mount();
  const remote = withoutNotificationTarget(observer);
  remote.observe(
    scope,
    'split',
    {
      type: 'permission_request',
      data: { sessionId: 'split', requestId: 'private-id' },
    },
    false,
    { target, attention: 'question', sessionTitle: 'private title' },
  );
  await vi.waitFor(() => expect(results()).toEqual(['created']));
  expect(events[0]).toMatchObject({ outcome: 'question' });
  expect(events[0]).not.toHaveProperty('sessionId');
  expect(JSON.stringify(events)).not.toContain('private');
});

it('distinguishes preparation, constructor and browser errors without leaking details', async () => {
  mount();
  const failure = new Error('private error');
  await act(async () => {
    vi.stubGlobal('crypto', {
      subtle: { digest: () => Promise.reject(failure) },
    });
    terminal('prepare');
    await vi.waitFor(() => expect(results()).toEqual(['prepare_error']));
    vi.stubGlobal('crypto', webcrypto);
    created.mockImplementationOnce(() => {
      throw failure;
    });
    terminal('constructor');
    await vi.waitFor(() => expect(results()).toContain('constructor_error'));
    terminal('async');
    await vi.waitFor(() => expect(created).toHaveBeenCalledTimes(2));
    created.mock.calls[1]![0].onerror();
  });
  expect(results()).toEqual([
    'prepare_error',
    'constructor_error',
    'created',
    'browser_error',
  ]);
  expect(JSON.stringify(events)).not.toContain('private');
  expect(settings.error).toBe(true);
});

it('reports authorization once, covering an automatic request and manual changes', async () => {
  BrowserNotification.permission = 'default';
  BrowserNotification.requestPermission.mockRejectedValueOnce(
    new Error('private'),
  );
  mount();
  await act(async () => {
    settings.requestPermissionOnce();
    settings.requestPermissionOnce();
  });
  expect(events).toEqual([
    {
      kind: 'setting',
      action: 'auto_enable',
      result: 'request_error',
      permission: 'default',
      enabled: true,
    },
  ]);
  await act(() => settings.setEnabled(false));
  BrowserNotification.permission = 'denied';
  await act(() => settings.setEnabled(true));
  BrowserNotification.permission = 'granted';
  vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
    throw new Error('private');
  });
  await act(() => settings.setEnabled(true));
  expect(results()).toEqual([
    'request_error',
    'saved',
    'not_granted',
    'storage_error',
  ]);
  expect(events[3]).toMatchObject({ enabled: true, action: 'enable' });
  expect(settings.persistent).toBe(false);
});

it('reports a superseded permission request without overwriting another tab', async () => {
  BrowserNotification.permission = 'default';
  mount();
  BrowserNotification.requestPermission.mockImplementationOnce(async () => {
    window.localStorage.setItem(BROWSER_NOTIFICATIONS_STORAGE_KEY, 'false');
    BrowserNotification.permission = 'granted';
    return 'granted';
  });
  await act(() => settings.setEnabled(true));
  expect(events).toEqual([
    {
      kind: 'setting',
      action: 'enable',
      enabled: false,
      result: 'superseded',
      permission: 'granted',
    },
  ]);
  expect(settings.enabled).toBe(false);
});

it('isolates synchronous and rejected callbacks from delivery and navigation', async () => {
  mount(
    vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('sync');
      })
      .mockRejectedValue(new Error('async')),
  );
  terminal();
  await vi.waitFor(() => expect(created).toHaveBeenCalledOnce());
  const [notification] = created.mock.calls[0]!;
  notification.onshow();
  notification.onclick();
  expect(notification.close).toHaveBeenCalledOnce();
  expect(settings.error).toBe(false);
});
