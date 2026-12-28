/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useI18n } from '../../i18n';
import { FieldDescription } from '../ui/field';

export function VideoEndpointHint({
  id,
  protocol,
  baseUrl,
}: {
  id: string;
  protocol: string;
  baseUrl: string;
}) {
  const { t } = useI18n();
  const missingWorkspace =
    protocol === 'dashscope-video' &&
    /^https?:\/\/([a-z0-9-]+\.maas\.aliyuncs\.com)(?:[/:]|$)/i.exec(
      baseUrl.trim(),
    );
  return (
    <FieldDescription id={id}>
      {missingWorkspace ? (
        <span className="text-destructive" role="alert">
          {t('settings.models.workspaceEndpoint')}{' '}
          <bdi dir="ltr">{`https://{WorkspaceId}.${missingWorkspace[1]}/api/v1`}</bdi>
        </span>
      ) : (
        t(`auth.videoBaseUrl.${protocol}`)
      )}
    </FieldDescription>
  );
}
