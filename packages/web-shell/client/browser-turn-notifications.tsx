/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { notificationExcerpt } from './notification-text';
import { writeUiPreference } from './config/desktop-ui-preferences';
import { getTranslator, loadLanguage, type WebShellLanguage } from './i18n';
import {
  BrowserNotificationSettingsContext,
  useBrowserNotificationSettings,
  type BrowserNotificationPermissionState as Permission,
} from './browser-notification-settings-context';
import {
  createTurnNotificationObserver,
  TurnNotificationContext,
  TurnNotificationNavigationContext,
  type TurnNotification,
} from './daemon/session/turn-notification-context';

export { useBrowserNotificationSettings };

export const BROWSER_NOTIFICATIONS_STORAGE_KEY =
  'qwen-code-web-shell-browser-notifications';
const CLAIMS_STORAGE_KEY = 'qwen-code-web-shell-notification-claims';
const AUTH_ATTEMPT_STORAGE_KEY =
  'qwen-code-web-shell-notification-authorization-attempted';
const MAX_CLAIMS = 1024;
const NOTIFICATION_ICON_URL = new URL(
  './assets/qwen-code-notification.png',
  import.meta.url,
).href;

type SettingResult =
  | 'saved'
  | 'not_granted'
  | 'request_error'
  | 'storage_error'
  | 'superseded';

type DeliveryResult =
  | 'cancelled'
  | 'superseded'
  | 'disabled'
  | 'not_granted'
  | 'foreground'
  | 'duplicate'
  | 'prepare_error'
  | 'constructor_error'
  | 'created'
  | 'browser_show'
  | 'browser_error'
  | 'click';

export type WebShellBrowserNotificationDiagnostic = {
  permission: Permission;
  enabled: boolean;
} & (
  | {
      kind: 'setting';
      action: 'enable' | 'disable' | 'auto_enable';
      result: SettingResult;
    }
  | {
      kind: 'delivery';
      outcome: TurnNotification['outcome'];
      sessionId?: string;
      promptId?: string;
      tagHash?: string;
      visible: boolean;
      focused: boolean;
      result: DeliveryResult;
    }
);

export interface WebShellBrowserNotificationsOptions {
  /** Initial preference when none is saved. Defaults to false; mounting alone never requests permission. */
  defaultEnabled?: boolean;
  /** Application name prefixed to notification titles. Defaults to QwenCode. */
  appName?: string;
  /** Image URL, including HTTPS CDN URLs. Defaults to the bundled Qwen Code icon. */
  iconUrl?: string;
  /** Keep the handler stable to receive late browser events. A show event cannot confirm OS display. */
  onDiagnostic?: (event: WebShellBrowserNotificationDiagnostic) => void;
}

type DiagnosticReporter = (
  event: () => WebShellBrowserNotificationDiagnostic,
) => void;

function diagnosticId(value?: string) {
  return typeof value === 'string' && /^[\w:-]{1,160}$/.test(value)
    ? value
    : undefined;
}

interface BrowserTurnNotificationsProps {
  children: ReactNode;
  language: WebShellLanguage;
  options?: WebShellBrowserNotificationsOptions;
  active?: boolean;
}

function permission(): Permission {
  return window.isSecureContext && typeof window.Notification === 'function'
    ? window.Notification.permission
    : 'unavailable';
}

function readStoredPreference(): string | null | undefined {
  try {
    return window.localStorage.getItem(BROWSER_NOTIFICATIONS_STORAGE_KEY);
  } catch {
    return undefined;
  }
}

function readPreference(defaultEnabled: boolean) {
  const stored = readStoredPreference();
  return {
    enabled: stored === 'true' || (stored === null && defaultEnabled),
    persistent: stored !== undefined,
  };
}

export function BrowserTurnNotifications({
  children,
  language,
  options,
  active = true,
}: BrowserTurnNotificationsProps) {
  if (typeof window === 'undefined' || window.top !== window.self)
    return <>{children}</>;
  return (
    <StandaloneNotifications
      language={language}
      options={options}
      active={active}
    >
      {children}
    </StandaloneNotifications>
  );
}

function StandaloneNotifications({
  children,
  language,
  options,
  active = true,
}: BrowserTurnNotificationsProps) {
  const activeRef = useRef(active);
  activeRef.current = active;
  const onDiagnostic = options?.onDiagnostic;
  const diagnosticRef = useRef<DiagnosticReporter | undefined>(undefined);
  const [navigationTarget] = useState(() => new EventTarget());
  const [appLanguage, syncLanguage] = useState<WebShellLanguage>();
  const [defaultEnabled] = useState(options?.defaultEnabled ?? false);
  const [preference, setPreference] = useState(() =>
    readPreference(defaultEnabled),
  );
  const [currentPermission, setPermission] = useState(permission);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const enabledRef = useRef(preference.enabled);
  const version = useRef(0);
  const mounted = useRef(true);
  const authorizationAttempted = useRef(false);
  const notifyRef = useRef<(turn: TurnNotification) => void>(() => {});
  const [observer] = useState(() =>
    createTurnNotificationObserver((turn) => notifyRef.current(turn)),
  );
  useLayoutEffect(() => {
    if (!active || !onDiagnostic) return;
    // A host can detach and reattach the same function while a notification is open.
    const report: DiagnosticReporter = (event) => {
      if (diagnosticRef.current !== report) return;
      try {
        void Promise.resolve(onDiagnostic(event())).catch(() => {});
      } catch {
        // Host diagnostics must never interrupt the notification or its click handler.
      }
    };
    diagnosticRef.current = report;
    return () => {
      diagnosticRef.current = undefined;
    };
  }, [active, onDiagnostic]);
  const refreshPermission = useCallback(() => setPermission(permission()), []);
  const savePreference = useCallback((enabled: boolean) => {
    enabledRef.current = enabled;
    let persistent = true;
    try {
      writeUiPreference(BROWSER_NOTIFICATIONS_STORAGE_KEY, String(enabled));
    } catch {
      persistent = false;
    }
    setPreference({ enabled, persistent });
    return persistent;
  }, []);

  useEffect(() => {
    mounted.current = true;
    const requestVersion = version;
    const sync = (event: StorageEvent) => {
      if (event.key !== null && event.key !== BROWSER_NOTIFICATIONS_STORAGE_KEY)
        return;
      version.current++;
      const next = readPreference(defaultEnabled);
      enabledRef.current = next.enabled;
      setPreference(next);
      setPending(false);
      refreshPermission();
    };
    window.addEventListener('storage', sync);
    window.addEventListener('focus', refreshPermission);
    return () => {
      mounted.current = false;
      requestVersion.current++;
      window.removeEventListener('storage', sync);
      window.removeEventListener('focus', refreshPermission);
    };
  }, [refreshPermission, defaultEnabled]);

  const setEnabled = useCallback(
    async (enabled: boolean, automatic = false) => {
      const request = ++version.current;
      const diagnose = diagnosticRef.current;
      const finish = (result: SettingResult) => {
        diagnose?.(() => ({
          kind: 'setting',
          action: automatic ? 'auto_enable' : enabled ? 'enable' : 'disable',
          result,
          permission: permission(),
          enabled: enabledRef.current,
        }));
      };
      setError(false);
      if (!enabled) {
        setPending(false);
        return finish(savePreference(false) ? 'saved' : 'storage_error');
      }
      const storedBeforeRequest = readStoredPreference();
      let nextPermission = permission();
      let requestFailed = false;
      if (nextPermission === 'default') {
        authorizationAttempted.current = true;
        try {
          window.localStorage.setItem(AUTH_ATTEMPT_STORAGE_KEY, 'true');
        } catch {
          // The mounted shell still remembers manual authorization attempts.
        }
        setPending(true);
        try {
          nextPermission = await window.Notification.requestPermission();
        } catch {
          requestFailed = true;
          if (mounted.current && request === version.current) setError(true);
        }
      }
      if (!mounted.current || request !== version.current)
        return finish('superseded');
      setPending(false);
      setPermission(permission());
      if (readStoredPreference() !== storedBeforeRequest) {
        const next = readPreference(defaultEnabled);
        enabledRef.current = next.enabled;
        setPreference(next);
        return finish('superseded');
      }
      if (nextPermission !== 'granted')
        return finish(requestFailed ? 'request_error' : 'not_granted');
      finish(savePreference(true) ? 'saved' : 'storage_error');
    },
    [savePreference, defaultEnabled],
  );

  const requestPermissionOnce = useCallback(() => {
    if (
      !activeRef.current ||
      authorizationAttempted.current ||
      permission() !== 'default' ||
      readStoredPreference() === 'false'
    )
      return;
    authorizationAttempted.current = true;
    try {
      if (window.localStorage.getItem(AUTH_ATTEMPT_STORAGE_KEY) === 'true')
        return;
      window.localStorage.setItem(AUTH_ATTEMPT_STORAGE_KEY, 'true');
    } catch {
      // Storage restrictions limit one-shot authorization to this mounted shell.
    }
    // Wait for Strict Mode's initial effect cleanup/setup before requesting.
    queueMicrotask(() => {
      if (
        mounted.current &&
        activeRef.current &&
        permission() === 'default' &&
        readStoredPreference() !== 'false'
      )
        void setEnabled(true, true);
    });
  }, [setEnabled]);

  notifyRef.current = (turn) => {
    const request = version.current;
    const diagnose = diagnosticRef.current;
    let tagHash: string | undefined;
    const report = (result: DeliveryResult) => {
      diagnose?.(() => ({
        kind: 'delivery',
        outcome: turn.outcome,
        // A panel on a different daemon deliberately omits the navigation target.
        ...(turn.target && {
          sessionId: diagnosticId(turn.target.sessionId),
          promptId: diagnosticId(turn.promptId),
        }),
        tagHash,
        result,
        enabled: enabledRef.current,
        permission: permission(),
        visible: document.visibilityState === 'visible',
        focused: document.hasFocus(),
      }));
    };
    const canShow = (): boolean => {
      if (!mounted.current || !activeRef.current) return false;
      if (request !== version.current) report('superseded');
      else if (!enabledRef.current) report('disabled');
      else if (permission() !== 'granted') report('not_granted');
      else if (document.visibilityState === 'visible' && document.hasFocus())
        report('foreground');
      else return true;
      return false;
    };
    if (turn.outcome === 'cancelled') return report('cancelled');
    if (!canShow()) return;
    let failure: DeliveryResult = 'prepare_error';
    const show = async () => {
      const notificationLanguage = appLanguage ?? language;
      const localeReady = loadLanguage(notificationLanguage);
      // Hash identities so notification tags and shared storage contain no paths.
      const digest = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(turn.key),
      );
      if (localeReady) await localeReady;
      if (!canShow()) return;
      const hash = Array.from(new Uint8Array(digest), (byte) =>
        byte.toString(16).padStart(2, '0'),
      ).join('');
      const tag = `qwen-code-turn:${hash}`;
      tagHash = hash.slice(0, 16);
      let attempted = false;
      const deliver = (shared: boolean) => {
        attempted = true;
        if (!canShow()) return;
        if (shared) {
          try {
            const raw: unknown = JSON.parse(
              window.localStorage.getItem(CLAIMS_STORAGE_KEY) ?? '[]',
            );
            const claims = Array.isArray(raw)
              ? raw
                  .filter((key): key is string => typeof key === 'string')
                  .slice(-MAX_CLAIMS)
              : [];
            if (claims.includes(tag)) return report('duplicate');
            window.localStorage.setItem(
              CLAIMS_STORAGE_KEY,
              JSON.stringify([...claims.slice(-(MAX_CLAIMS - 1)), tag]),
            );
          } catch {
            // Storage restrictions degrade to page-local deduplication and tag replacement.
          }
        }
        const t = getTranslator(notificationLanguage);
        const appName = options?.appName?.trim() || 'QwenCode';
        const title = notificationExcerpt(turn.sessionTitle ?? '', 60);
        const prompt = notificationExcerpt(turn.promptText ?? '', 80);
        const excerpt =
          turn.outcome === 'failed'
            ? ''
            : notificationExcerpt(turn.responseText ?? '', 120);
        const status = t(`browserNotifications.${turn.outcome}`);
        failure = 'constructor_error';
        const notification = new window.Notification(
          title ? `${appName} · ${title}` : appName,
          {
            body: [
              status,
              prompt && t('browserNotifications.prompt', { text: prompt }),
              excerpt && t('browserNotifications.reply', { text: excerpt }),
            ]
              .filter(Boolean)
              .join('\n'),
            icon: options?.iconUrl?.trim() || NOTIFICATION_ICON_URL,
            tag,
            ...{ renotify: false },
          },
        );
        notification.onclick = () => {
          report('click');
          try {
            window.focus();
          } catch {
            // Browsers may deny focus even though the page can still navigate.
          }
          try {
            if (turn.target) {
              navigationTarget.dispatchEvent(
                new CustomEvent('qwen:open-session', { detail: turn.target }),
              );
            }
          } finally {
            notification.close();
          }
        };
        let acknowledged = false;
        const acknowledge = (result: 'browser_show' | 'browser_error') => {
          if (acknowledged) return;
          acknowledged = true;
          report(result);
        };
        if (diagnose) notification.onshow = () => acknowledge('browser_show');
        notification.onerror = () => {
          if (mounted.current) setError(true);
          acknowledge('browser_error');
        };
        report('created');
      };
      if (navigator.locks) {
        try {
          await navigator.locks.request(CLAIMS_STORAGE_KEY, () =>
            deliver(true),
          );
        } catch (failure) {
          if (attempted) throw failure;
          deliver(false);
        }
      } else deliver(false);
    };
    void show().catch(() => {
      if (mounted.current) setError(true);
      report(failure);
    });
  };

  return (
    <TurnNotificationNavigationContext.Provider
      value={active ? navigationTarget : undefined}
    >
      <TurnNotificationContext.Provider value={active ? observer : undefined}>
        <BrowserNotificationSettingsContext.Provider
          value={
            active
              ? {
                  ...preference,
                  permission: currentPermission,
                  pending,
                  error,
                  setEnabled,
                  requestPermissionOnce,
                  refreshPermission,
                  syncLanguage,
                }
              : undefined
          }
        >
          {children}
        </BrowserNotificationSettingsContext.Provider>
      </TurnNotificationContext.Provider>
    </TurnNotificationNavigationContext.Provider>
  );
}
