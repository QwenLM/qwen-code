/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import {
  webPreviewServices,
  type PreviewSources,
} from './web-preview-services';

export function WebPreviewServices({
  sources,
  baseUrl,
  onOpen,
}: {
  sources?: PreviewSources;
  baseUrl: string;
  onOpen: (url: string) => void;
}) {
  const { t } = useI18n();
  const services =
    sources && webPreviewServices(sources, window.location.href, baseUrl);
  if (!services?.length) return <p>{t('webPreview.empty')}</p>;
  return (
    <div className="flex w-full max-w-sm flex-col gap-2">
      <p>{t('webPreview.services.heading')}</p>
      {services.map(({ url, source }) => (
        <Button
          key={url.origin}
          type="button"
          variant="outline"
          className="h-auto flex-wrap justify-between gap-1 py-2 whitespace-normal text-foreground"
          onClick={() => onOpen(url.href)}
        >
          <span
            className="min-w-0 text-left [overflow-wrap:anywhere]"
            dir="ltr"
          >
            {url.origin}
          </span>
          <span className="text-xs text-muted-foreground">
            {t(
              source === 'monitor'
                ? 'webPreview.services.monitor'
                : 'webPreview.services.published',
            )}
          </span>
        </Button>
      ))}
      <p className="text-xs">{t('webPreview.services.local')}</p>
    </div>
  );
}
