/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { isWebPreviewSnapshotArtifact } from '../artifacts/artifactUtils';
import { Button } from '../ui/button';
import { parseWebPreviewUrl } from './web-preview';

export function PreviewVersion({
  artifact,
  baseUrl,
  onOpenLivePage,
}: {
  artifact?: DaemonSessionArtifact;
  baseUrl?: string;
  onOpenLivePage?: (url: string) => void;
}) {
  const { t } = useI18n();
  const label = (
    <span className="w-fit shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs font-medium text-foreground">
      {t(artifact ? 'webPreview.versionSaved' : 'webPreview.versionLive')}
    </span>
  );
  if (!artifact) return label;

  const published = artifact.metadata?.['publishedUrl'];
  const live =
    onOpenLivePage &&
    baseUrl &&
    isWebPreviewSnapshotArtifact(artifact) &&
    artifact.storage === 'published' &&
    artifact.kind === 'html' &&
    artifact.source === 'tool' &&
    artifact.toolName?.toLowerCase() === 'artifact' &&
    typeof published === 'string'
      ? parseWebPreviewUrl(published, window.location.href, baseUrl)
      : undefined;
  const turns = artifact.turnAttributions;
  const created = turns?.filter((entry) => entry.action === 'created');
  const turnId = turns?.length
    ? created?.length === 1
      ? created[0]?.turnId
      : undefined
    : artifact.turnId;
  const saved = new Date(Date.parse(artifact.createdAt));
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
      {label}
      {Number.isFinite(saved.getTime()) && (
        <time dateTime={artifact.createdAt} className="tabular-nums">
          {saved.toLocaleString()}
        </time>
      )}
      {turnId?.trim() && (
        <span className="max-w-full truncate" title={turnId}>
          {t('webPreview.versionTurn')} <bdi>{turnId}</bdi>
        </span>
      )}
      {live && onOpenLivePage && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => onOpenLivePage(live.href)}
        >
          {t('webPreview.openLivePage')}
        </Button>
      )}
    </div>
  );
}
