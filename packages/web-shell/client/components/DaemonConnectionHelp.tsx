import { useState } from 'react';
import { useTranslator, type WebShellLanguage } from '../i18n';
import type { RemoteConnectionFailure } from '../daemon/connection-diagnosis.js';
import { writeClipboardText } from '../utils/clipboard';
import { Button } from './ui/button';

const DEFAULT_HELP_KEYS = [
  'daemon.connection.setupCommand',
  'daemon.connection.setupHttps',
  'daemon.connection.setupOrigins',
  'daemon.connection.existingService',
] as const;

const FAILURE_HELP_KEYS: Record<RemoteConnectionFailure, readonly string[]> = {
  'origin-denied': ['daemon.connection.setupOrigins'],
  'cross-origin-blocked': ['daemon.connection.setupOrigins'],
  'network-or-cert': ['daemon.connection.setupHttps'],
  'allowed-probe-failed': [],
};

export function CopyPageOriginButton({
  language,
}: {
  language: WebShellLanguage;
}) {
  const t = useTranslator(language);
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');

  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => {
          setState('idle');
          void writeClipboardText(window.location.origin).then(
            () => setState('copied'),
            () => setState('failed'),
          );
        }}
      >
        {t('daemon.connection.copyOrigin')}
      </Button>
      {state === 'copied' && (
        <span aria-live="polite" className="text-xs text-muted-foreground">
          {t('daemon.connection.copyOriginCopied')}
        </span>
      )}
      {state === 'failed' && (
        <span aria-live="polite" className="text-xs text-destructive">
          {t('daemon.connection.copyOriginFailed')}
        </span>
      )}
    </span>
  );
}

export function DaemonConnectionHelp({
  language,
  expanded = false,
  failure,
}: {
  language: WebShellLanguage;
  expanded?: boolean;
  failure?: RemoteConnectionFailure;
}) {
  const t = useTranslator(language);
  const pageOrigin = window.location.origin;
  const helpKeys = failure ? FAILURE_HELP_KEYS[failure] : DEFAULT_HELP_KEYS;

  return (
    <details
      open={expanded || undefined}
      className="text-sm text-muted-foreground"
    >
      <summary className="cursor-pointer">
        {t('daemon.connection.setup')}
      </summary>
      <div className="mt-2 flex min-w-0 flex-col gap-2">
        <p>
          {t('daemon.connection.pageOrigin')}:{' '}
          <code className="break-all">{pageOrigin}</code>
        </p>
        {helpKeys.map((key) => (
          <p key={key}>{t(key)}</p>
        ))}
      </div>
    </details>
  );
}
