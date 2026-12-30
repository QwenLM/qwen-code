/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import type { ReactNode } from 'react';
import { useI18n } from '../../i18n';
import type { ArtifactWorkspaceActions } from './artifact-workspace-target';
import styles from './ArtifactPanel.module.css';

export function ArtifactDetailTab({
  artifacts,
  artifactId,
  sourceSessionId,
  workspaceActions,
  previewContent,
  loading,
  error,
  renderArtifact,
}: {
  artifacts: readonly DaemonSessionArtifact[];
  artifactId: string;
  sourceSessionId?: string;
  workspaceActions?: ArtifactWorkspaceActions;
  previewContent?: string;
  loading?: boolean;
  error?: string | null;
  renderArtifact: (
    artifact: DaemonSessionArtifact,
    props: {
      sourceSessionId?: string;
      workspaceActions?: ArtifactWorkspaceActions;
      previewContent?: string;
    },
  ) => ReactNode;
}) {
  const { t } = useI18n();
  const artifact = artifacts.find((item) => item.id === artifactId);
  if (artifact) {
    return renderArtifact(artifact, {
      sourceSessionId,
      workspaceActions,
      previewContent,
    });
  }
  if (loading)
    return <div className={styles.empty}>{t('artifact.loading')}</div>;
  if (error) return <div className={styles.empty}>{error}</div>;
  return <div className={styles.empty}>{t('artifact.notFound')}</div>;
}
