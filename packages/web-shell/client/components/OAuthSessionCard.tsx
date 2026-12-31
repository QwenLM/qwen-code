import { useCallback, useEffect, useRef, useState } from 'react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import { useDaemonAvailability } from '../daemon/availability-context.js';
import { createDaemonRestRequest } from '../daemon/rest-request.js';
import { useI18n } from '../i18n';
import type { PublicOAuthProviderType } from '../utils/oauth-login-url.js';
import { Button } from './ui/button';

export interface OAuthSessionItem {
  id: string;
  providerId: string;
  providerType: PublicOAuthProviderType;
  subject: string;
  displayName: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  idleExpiresAt: number;
  userAgent?: string;
  current?: boolean;
}

export interface OAuthSecurityAlertItem {
  code: string;
  severity: 'warning';
  count: number;
  capped?: boolean;
  lastOccurredAt: number;
  providers?: readonly string[];
  message: string;
}

export interface OAuthSecurityAlertsSnapshot {
  alerts: readonly OAuthSecurityAlertItem[];
  acknowledgedAt: number | null;
}

export interface OAuthSessionSnapshot {
  enabled: boolean;
  allowBearer: boolean;
  authenticatedVia: 'oauth' | 'bearer';
  currentSession: OAuthSessionItem | null;
  sessions: OAuthSessionItem[];
  alerts?: OAuthSecurityAlertsSnapshot;
}

function formatTimestamp(ms: number): string {
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return String(ms);
  }
}

function isValidTimestamp(ms: unknown): ms is number {
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0;
}

export function OAuthSessionCard({
  onSignedOut = () => window.location.reload(),
  showAlerts = true,
}: {
  onSignedOut?: () => void;
  showAlerts?: boolean;
} = {}) {
  const { baseUrl, token, client } = useWorkspace();
  const available = useDaemonAvailability() === 'available';
  const { t } = useI18n();
  const [snapshot, setSnapshot] = useState<OAuthSessionSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [acknowledging, setAcknowledging] = useState(false);
  const [error, setError] = useState('');
  const requestIdRef = useRef(0);
  const connectionIdRef = useRef(0);
  useEffect(() => {
    setSnapshot(null);
    setError('');
    setBusy(false);
    setAcknowledging(false);
    return () => {
      connectionIdRef.current += 1;
      requestIdRef.current += 1;
    };
  }, [baseUrl, token]);

  const loadSnapshot = useCallback(
    async (isCancelled?: () => boolean) => {
      const requestId = ++requestIdRef.current;
      const isStale = () =>
        isCancelled?.() === true || requestId !== requestIdRef.current;
      try {
        const response = await createDaemonRestRequest(
          baseUrl,
          token,
          client,
        )('/auth/oauth/session', { method: 'GET' });
        if (isStale()) return;
        if (!response.ok) {
          if (response.status < 500 && response.status !== 429) {
            setSnapshot(null);
          }
          return;
        }
        const data = (await response.json()) as Partial<OAuthSessionSnapshot>;
        if (isStale()) return;
        if (data.enabled !== true || !Array.isArray(data.sessions)) {
          setSnapshot(null);
          return;
        }
        const alerts =
          data.alerts && Array.isArray(data.alerts.alerts)
            ? {
                alerts: data.alerts.alerts.filter(
                  (alert) => typeof alert?.code === 'string',
                ),
                acknowledgedAt:
                  typeof data.alerts.acknowledgedAt === 'number'
                    ? data.alerts.acknowledgedAt
                    : null,
              }
            : undefined;
        setSnapshot({
          enabled: true,
          allowBearer: data.allowBearer !== false,
          authenticatedVia:
            data.authenticatedVia === 'oauth' ? 'oauth' : 'bearer',
          currentSession: data.currentSession ?? null,
          sessions: data.sessions,
          ...(alerts ? { alerts } : {}),
        });
        setError('');
      } catch {
        // Non-OAuth or older daemons do not expose this route.
      }
    },
    [baseUrl, token, client],
  );

  useEffect(() => {
    if (!available) return;
    let cancelled = false;
    void loadSnapshot(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [available, loadSnapshot]);

  if (!snapshot) return null;

  const hasOtherSessions = snapshot.sessions.some((item) => !item.current);
  const activeAlerts = showAlerts ? (snapshot.alerts?.alerts ?? []) : [];

  const handleAcknowledgeAlerts = async () => {
    const connectionId = connectionIdRef.current;
    const isCurrent = () => connectionIdRef.current === connectionId;
    setBusy(true);
    setAcknowledging(true);
    setError('');
    try {
      const request = createDaemonRestRequest(baseUrl, token, client);
      // A blanket acknowledgement would clear categories that arrived
      // after this card loaded. Refresh once all visible codes have settled.
      const results = await Promise.allSettled(
        activeAlerts.map(({ code }) =>
          request('/auth/oauth/alerts/ack', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code }),
          }),
        ),
      );
      if (!isCurrent()) return;
      const failed = activeAlerts.filter((_, i) => {
        const result = results[i]!;
        return result.status === 'rejected' || !result.value.ok;
      });
      // Keep retry scoped to failed codes even if the refresh is unavailable.
      if (failed.length < activeAlerts.length) {
        setSnapshot({
          ...snapshot,
          alerts: { ...snapshot.alerts!, alerts: failed },
        });
        await loadSnapshot();
      }
      if (isCurrent() && failed.length > 0) {
        setError(t('oauthSession.ackFailed'));
      }
    } catch {
      if (isCurrent()) setError(t('oauthSession.ackFailed'));
    } finally {
      if (isCurrent()) {
        setBusy(false);
        setAcknowledging(false);
      }
    }
  };

  const handleSignOut = async () => {
    setBusy(true);
    setError('');
    try {
      const response = await createDaemonRestRequest(
        baseUrl,
        token,
        client,
      )('/auth/oauth/logout', { method: 'POST' });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      onSignedOut();
    } catch {
      setError(t('oauthSession.actionFailed'));
    } finally {
      setBusy(false);
    }
  };

  const handleRevoke = async (session: OAuthSessionItem) => {
    setBusy(true);
    setError('');
    try {
      const response = await createDaemonRestRequest(
        baseUrl,
        token,
        client,
      )(`/auth/oauth/sessions/${encodeURIComponent(session.id)}`, {
        method: 'DELETE',
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      if (session.current) {
        onSignedOut();
        return;
      }
      await loadSnapshot();
    } catch {
      setError(t('oauthSession.actionFailed'));
    } finally {
      setBusy(false);
    }
  };

  const handleSignOutOthers = async () => {
    setBusy(true);
    setError('');
    try {
      const response = await createDaemonRestRequest(
        baseUrl,
        token,
        client,
      )('/auth/oauth/sessions/revoke-all', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ includeCurrent: false }),
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      await loadSnapshot();
    } catch {
      setError(t('oauthSession.actionFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      aria-label={t('oauthSession.title')}
      className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4 text-card-foreground"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex flex-col gap-0.5">
          <h3 className="text-sm font-semibold">{t('oauthSession.title')}</h3>
          <p className="text-xs text-muted-foreground">
            {t('oauthSession.description')}
          </p>
        </div>
        {snapshot.authenticatedVia === 'oauth' && snapshot.currentSession && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => void handleSignOut()}
          >
            {t('oauthSession.signOut')}
          </Button>
        )}
      </div>

      {snapshot.authenticatedVia === 'oauth' && snapshot.currentSession ? (
        <div className="rounded-md bg-muted/50 px-3 py-2 text-xs">
          <span className="text-muted-foreground">
            {t('oauthSession.signedInAs')}:{' '}
          </span>
          <span className="font-medium">
            {snapshot.currentSession.displayName}
          </span>
          <span className="text-muted-foreground">
            {' '}
            ({snapshot.currentSession.providerId})
          </span>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          {t('oauthSession.viaBearer')}
        </p>
      )}

      {activeAlerts.length > 0 && (
        <div
          role="status"
          data-oauth-security-alerts="true"
          className="flex flex-col gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-foreground">
              {t('oauthSession.alertsSummary', { count: activeAlerts.length })}
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              data-oauth-alerts-ack="all"
              onClick={() => void handleAcknowledgeAlerts()}
            >
              {acknowledging
                ? t('oauthSession.acknowledging')
                : t('oauthSession.acknowledgeAlert')}
            </Button>
          </div>
          <ul className="flex flex-col gap-1 text-muted-foreground">
            {activeAlerts.map((item) => (
              <li key={item.code} className="break-words">
                {item.message}
              </li>
            ))}
          </ul>
        </div>
      )}

      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}

      {snapshot.sessions.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {t('oauthSession.noSessions')}
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {snapshot.sessions.map((session) => (
            <li
              key={session.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 px-3 py-2 text-xs"
            >
              <div className="flex min-w-0 flex-col gap-0.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium">{session.displayName}</span>
                  <span className="text-muted-foreground">
                    · {t('oauthSession.provider')}: {session.providerId}
                  </span>
                  {session.current && (
                    <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[11px] font-medium text-primary">
                      {t('oauthSession.currentDevice')}
                    </span>
                  )}
                </div>
                <span className="text-muted-foreground">
                  {[
                    isValidTimestamp(session.createdAt)
                      ? `${t('oauthSession.signedInAt')}: ${formatTimestamp(session.createdAt)}`
                      : null,
                    isValidTimestamp(session.lastSeenAt)
                      ? `${t('oauthSession.lastSeenAt')}: ${formatTimestamp(session.lastSeenAt)}`
                      : null,
                    isValidTimestamp(session.expiresAt)
                      ? `${t('oauthSession.expiresAt')}: ${formatTimestamp(session.expiresAt)}`
                      : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
                {session.userAgent && (
                  <span className="truncate text-muted-foreground">
                    {session.userAgent}
                  </span>
                )}
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => void handleRevoke(session)}
              >
                {session.current
                  ? t('oauthSession.signOut')
                  : t('oauthSession.revoke')}
              </Button>
            </li>
          ))}
        </ul>
      )}

      {hasOtherSessions && (
        <div className="flex justify-end">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => void handleSignOutOthers()}
          >
            {t('oauthSession.signOutOthers')}
          </Button>
        </div>
      )}
    </section>
  );
}
