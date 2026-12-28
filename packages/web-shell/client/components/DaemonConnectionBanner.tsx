import { useEffect, useState } from 'react';
import { getDaemonBaseUrl } from '../config/daemon';
import {
  useDaemonAvailability,
  useDaemonAvailabilityController,
  useDaemonAvailabilityReason,
} from '../daemon/availability-context.js';
import { createDaemonRestRequest } from '../daemon/rest-request.js';
import { useI18n } from '../i18n';
import {
  buildOAuthLoginUrlForHref,
  parsePublicOAuthProviders,
  type PublicOAuthProvider,
} from '../utils/oauth-login-url.js';
import { Alert, AlertDescription } from './ui/alert';
import { Button } from './ui/button';

export function DaemonConnectionBanner({
  onStartOAuth = (loginUrl) => {
    window.location.assign(loginUrl);
  },
  onReload = () => {
    window.location.reload();
  },
}: {
  onStartOAuth?: (loginUrl: string) => void;
  onReload?: () => void;
} = {}) {
  const state = useDaemonAvailability();
  const reason = useDaemonAvailabilityReason();
  const controller = useDaemonAvailabilityController();
  const { t } = useI18n();
  const baseUrl = getDaemonBaseUrl() || window.location.origin;
  const sameOrigin = baseUrl === window.location.origin;
  const [oauthProviders, setOAuthProviders] = useState<PublicOAuthProvider[]>();

  useEffect(() => {
    if (state !== 'auth-required' || !sameOrigin) {
      setOAuthProviders(undefined);
      return;
    }
    let cancelled = false;
    const abortController = new AbortController();
    const request = createDaemonRestRequest(
      baseUrl,
      undefined,
      undefined,
      true,
    );
    void (async () => {
      try {
        const response = await request('/auth/oauth/config', {
          method: 'GET',
          signal: abortController.signal,
        });
        if (!response.ok) return;
        const body = (await response.json()) as {
          enabled?: unknown;
          providers?: unknown;
        };
        if (body?.enabled !== true) return;
        const providers = parsePublicOAuthProviders(body.providers);
        if (providers.length === 0) return;
        if (!cancelled) setOAuthProviders(providers);
      } catch {
        // Non-OAuth daemons and transient failures keep the bearer fallback.
      }
    })();
    return () => {
      cancelled = true;
      abortController.abort();
    };
  }, [state, sameOrigin, baseUrl]);

  if (state === 'available') return null;
  const oauthSessionExpired =
    state === 'auth-required' && Boolean(oauthProviders?.length);
  const messageKey = oauthSessionExpired
    ? 'daemon.connection.oauthSessionExpired'
    : state === 'auth-required'
      ? 'daemon.connection.authRequired'
      : reason === 'offline'
        ? 'daemon.connection.offline'
        : 'daemon.connection.paused';
  return (
    <Alert
      className="rounded-none border-x-0 border-t-0"
      data-testid="daemon-connection-banner"
      data-reason={reason}
    >
      <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
        <span>{t(messageKey)}</span>
        <div className="flex shrink-0 items-center gap-2">
          {oauthSessionExpired && oauthProviders && (
            <Button
              size="sm"
              onClick={() => {
                const [provider] = oauthProviders;
                if (oauthProviders.length === 1) {
                  onStartOAuth(
                    buildOAuthLoginUrlForHref(
                      baseUrl,
                      provider.id,
                      window.location.href,
                    ),
                  );
                } else {
                  onReload();
                }
              }}
            >
              {t('daemon.connection.relogin')}
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            onClick={() => void controller?.check(true)}
          >
            {t('daemon.connection.retry')}
          </Button>
        </div>
      </AlertDescription>
    </Alert>
  );
}
