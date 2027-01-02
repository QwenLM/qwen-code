/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import { DownloadIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { extractErrorDetail } from '../../utils/errorDetail';
import { handleNativeDownload } from '../../utils/saveBlob.js';
import { FileTypeIcon } from '../FileTypeIcon';
import styles from './ArtifactPanel.module.css';
import { formatArtifactSize } from './artifactUtils';

export function SourceBlobPreview({
  data,
  title,
  image,
  onDownloadUrl,
  showDownload = true,
}: {
  data: Blob;
  title: string;
  image: boolean;
  onDownloadUrl?: (url: string) => void;
  showDownload?: boolean;
}) {
  const [url, setUrl] = useState<string>();
  const { t } = useI18n();
  const [downloadError, setDownloadError] = useState<string>();
  useEffect(() => {
    const objectUrl = URL.createObjectURL(data);
    setUrl(objectUrl);
    onDownloadUrl?.(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [data, onDownloadUrl]);
  return url ? (
    <div className={styles.imagePreviewWrap}>
      {image ? (
        <img className={styles.imagePreview} src={url} alt={title} />
      ) : (
        <UnsupportedAttachmentPreview
          name={title}
          mimeType={data.type}
          size={data.size}
        />
      )}
      {showDownload && (
        <a
          href={url}
          download={title}
          aria-label={t('artifact.downloadFile', { name: title })}
          onClick={(event) => {
            setDownloadError(undefined);
            handleNativeDownload(
              event,
              (error) => setDownloadError(extractErrorDetail(error)),
              undefined,
              data,
            );
          }}
        >
          <DownloadIcon />
        </a>
      )}
      {downloadError && <div role="alert">{downloadError}</div>}
    </div>
  ) : null;
}

export function UnsupportedAttachmentPreview({
  name,
  mimeType,
  size,
}: {
  name: string;
  mimeType: string;
  size: number;
}) {
  const { t } = useI18n();
  return (
    <div className={styles.unsupportedAttachmentPreview}>
      <FileTypeIcon name={name} mimeType={mimeType} aria-hidden="true" />
      <div>{t('attachment.previewUnsupported')}</div>
      <div className={styles.unsupportedAttachmentMeta}>
        {mimeType} · {formatArtifactSize(size)}
      </div>
    </div>
  );
}
