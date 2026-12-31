/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';

export function PreviewStatus({
  loading,
  capturing,
  ready,
  local,
  onRetry,
}: {
  loading: boolean;
  capturing: boolean;
  ready: boolean;
  local: boolean;
  onRetry?: () => void;
}) {
  const { t } = useI18n();
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!loading) return;
    const timer = window.setTimeout(() => setSlow(true), 10_000);
    return () => window.clearTimeout(timer);
  }, [loading]);

  return (
    <div className="shrink-0 space-y-1 text-xs text-muted-foreground">
      {onRetry && (
        <div className="flex flex-wrap items-center gap-1">
          <span role="alert" className="text-destructive">
            {t('webPreview.bridgeFailed')}
          </span>
          <Button type="button" variant="outline" size="sm" onClick={onRetry}>
            {t('webPreview.retryCapture')}
          </Button>
        </div>
      )}
      <p role="status">
        {capturing && !ready
          ? t('webPreview.waitingBridge')
          : loading && !slow
            ? t('webPreview.loadingFrame')
            : !capturing && slow
              ? t('webPreview.checkFrame')
              : null}
      </p>
      <p>
        {t(
          !local
            ? 'webPreview.remoteCapture'
            : capturing
              ? 'webPreview.stopReload'
              : 'webPreview.startReload',
        )}
      </p>
    </div>
  );
}
