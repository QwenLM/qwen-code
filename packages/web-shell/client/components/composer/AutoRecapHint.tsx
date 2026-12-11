/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { XIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';

export function AutoRecapHint({
  recap,
  onDismiss,
}: {
  recap: string | null;
  onDismiss: () => void;
}) {
  const { t } = useI18n();
  if (!recap) return null;
  return (
    <div
      className="flex min-w-0 items-center gap-1 px-2 text-sm text-muted-foreground"
      data-web-shell-automatic-recap
    >
      <span className="min-w-0 flex-1 truncate" role="status" title={recap}>
        {t('recap.label')}: {recap}
      </span>
      <Button
        aria-label={t('recap.dismiss')}
        onClick={onDismiss}
        size="icon-xs"
        type="button"
        variant="ghost"
      >
        <XIcon aria-hidden />
      </Button>
    </div>
  );
}
