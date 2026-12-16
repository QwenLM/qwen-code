import type { PromptImage } from '../../adapters/promptTypes';
import { getPastedImageUpload } from '../../hooks/pasted-image-uploads';
import { useI18n } from '../../i18n';
import styles from '../ChatEditor.module.css';

export function PastedImageUploadStatus({ image }: { image: PromptImage }) {
  const { t } = useI18n();
  const upload = getPastedImageUpload(image);
  if (!upload) return null;

  if (upload.status === 'uploading') {
    const progress = Math.min(99, Math.round(upload.progress * 100));
    return (
      <div className={styles.imageUploadStatus}>
        <progress
          aria-label={t('composer.upload.uploading')}
          max={100}
          value={progress}
        />
        <span className={styles.imageUploadStatusText}>{progress}%</span>
      </div>
    );
  }

  return (
    <span className={styles.imageUploadStatus} role="status">
      <span className={styles.imageUploadStatusText}>
        {t(
          upload.status === 'done'
            ? 'composer.upload.done'
            : 'composer.upload.error',
        )}
      </span>
    </span>
  );
}
