/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, type Dispatch, type SetStateAction } from 'react';
import type { ArtifactPanelTab } from './components/artifacts/ArtifactPanel';
import { useI18n } from './i18n';
import { randomUUID } from './utils/random-uuid.js';

export function useOpenWebPreviewUrl(
  setArtifactPanelTabs: Dispatch<SetStateAction<ArtifactPanelTab[]>>,
  setActiveArtifactPanelTabId: Dispatch<SetStateAction<string | null>>,
  setArtifactPanelOpen: Dispatch<SetStateAction<boolean>>,
) {
  const { t } = useI18n();
  return useCallback(
    (url: string) => {
      const id = `web-preview:${randomUUID()}`;
      setArtifactPanelTabs((tabs) => [
        ...tabs,
        {
          id,
          kind: 'web_preview',
          title: t('webPreview.title'),
          url,
          viewport: 'desktop',
        },
      ]);
      setActiveArtifactPanelTabId(id);
      setArtifactPanelOpen(true);
    },
    [
      setActiveArtifactPanelTabId,
      setArtifactPanelOpen,
      setArtifactPanelTabs,
      t,
    ],
  );
}
