/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';

const details = {
  en: 'Live preview details',
  'zh-CN': '实时预览说明',
  'zh-TW': '即時預覽說明',
  ja: 'ライブプレビューの詳細',
  ru: 'О live-просмотре',
  ar: 'تفاصيل المعاينة المباشرة',
};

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
  const { language, t } = useI18n();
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
      {(loading || (capturing && !ready)) && (
        <p role="status">
          {t(
            capturing
              ? 'webPreview.waitingBridge'
              : slow
                ? 'webPreview.checkFrame'
                : 'webPreview.loadingFrame',
          )}
        </p>
      )}
      {local && (
        <p>
          {t(capturing ? 'webPreview.stopReload' : 'webPreview.startReload')}
        </p>
      )}
      <details>
        <summary className="cursor-pointer text-foreground">
          {details[language]}
        </summary>
        <p>{t('webPreview.live')}</p>
        <p>
          {t(ready ? 'webPreview.currentAddress' : 'webPreview.entryAddress')}
        </p>
        {!local && <p>{t('webPreview.remoteCapture')}</p>}
        {!loading && !capturing && <p>{t('webPreview.checkFrame')}</p>}
      </details>
    </div>
  );
}
