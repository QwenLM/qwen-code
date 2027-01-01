/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { XIcon } from 'lucide-react';
import type { PromptImage } from '../adapters/promptTypes';
import { useI18n } from '../i18n';
import { Button } from './ui/button';
import styles from './ChatEditor.module.css';

export function DraftImagePreview({
  id,
  image,
  onClose,
}: {
  id: string;
  image: PromptImage;
  onClose: () => void;
}) {
  const { t } = useI18n();
  return (
    <div
      id={id}
      className={styles.draftImagePreview}
      data-web-shell-draft-image-preview
    >
      <img
        src={`data:${image.media_type};base64,${image.data}`}
        alt={t('turnOutputs.imagePreview')}
      />
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={t('common.close')}
        onClick={onClose}
      >
        <XIcon aria-hidden="true" />
      </Button>
    </div>
  );
}

export function DraftImageThumbnail({
  image,
  previewId,
  expanded,
  onPreview,
  onDockPreview,
}: {
  image: PromptImage;
  previewId: string;
  expanded: boolean;
  onPreview?: (image: PromptImage) => void;
  onDockPreview?: (src: string) => void;
}) {
  const { t } = useI18n();
  const src = `data:${image.media_type};base64,${image.data}`;
  if (!onPreview && !onDockPreview) return <img src={src} alt="" />;
  return (
    <Button
      type="button"
      variant="ghost"
      className={styles.imagePreviewTrigger}
      aria-label={t('turnOutputs.imagePreview')}
      aria-controls={expanded ? previewId : undefined}
      aria-expanded={onPreview ? expanded : undefined}
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => {
        if (onPreview) {
          event.stopPropagation();
          onPreview(image);
        } else {
          onDockPreview?.(src);
        }
      }}
    >
      <img src={src} alt="" />
    </Button>
  );
}
