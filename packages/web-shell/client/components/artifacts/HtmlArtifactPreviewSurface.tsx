/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useI18n } from '../../i18n';
import { extractErrorDetail } from '../../utils/errorDetail';
import { loadArtifactPreviewBody, wrapArtifactPreview } from './artifactUtils';
import { HtmlArtifactPreviewWorkbench } from './HtmlArtifactPreviewWorkbench';
import styles from './ArtifactPanel.module.css';

export function HtmlArtifactPreviewSurface({
  content,
  workspacePath,
  renderSource,
  showRefreshControl,
  showSourceControl,
}: {
  content: string;
  workspacePath: string;
  renderSource: (source: string) => ReactNode;
  showRefreshControl?: boolean;
  showSourceControl?: boolean;
}) {
  return (
    <HtmlArtifactPreviewWorkbench
      content={content}
      workspacePath={workspacePath}
      renderPreview={(revision) => (
        <RenderedHtmlPreview
          key={revision}
          content={content}
          workspacePath={workspacePath}
        />
      )}
      showRefreshControl={showRefreshControl}
      showSourceControl={showSourceControl}
      renderSource={renderSource}
    />
  );
}

function RenderedHtmlPreview({
  content,
  workspacePath,
}: {
  content: string;
  workspacePath: string;
}) {
  const { t } = useI18n();
  const title = t('artifact.previewTitle', { path: workspacePath });
  const [previewBody, setPreviewBody] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    setPreviewBody(null);
    setError(null);
    void loadArtifactPreviewBody(content, controller.signal).then(
      (body) => {
        if (!controller.signal.aborted) setPreviewBody(body);
      },
      (loadError: unknown) => {
        if (!controller.signal.aborted) setError(extractErrorDetail(loadError));
      },
    );
    return () => controller.abort();
  }, [content]);
  const document = useMemo(
    () =>
      previewBody === null ? null : wrapArtifactPreview(previewBody, title),
    [previewBody, title],
  );
  if (error)
    return (
      <div className={styles.previewError}>
        {t('artifact.previewFailed', { message: error })}
      </div>
    );
  if (document === null)
    return <div className={styles.empty}>{t('attachment.loadingPreview')}</div>;
  return (
    <iframe
      className={`${styles.htmlPreview} ${styles.htmlWorkbenchPreview}`}
      referrerPolicy="no-referrer"
      sandbox="allow-scripts"
      srcDoc={document}
      title={title}
    />
  );
}
