/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import type { DaemonSessionTaskWithWorkflowStatus } from '@qwen-code/sdk/daemon';
import { CircleHelpIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { explainDisplayLabel } from '../../utils/composerTasks';
import type { ArtifactEditOptions } from './artifact-composer';
import { ArtifactEditButton } from './TurnOutputs';
import { useSourceObservation } from './artifact-source-context';
import type { WebShellSessionArtifact } from './session-artifact-contract';
import styles from './ArtifactPanel.module.css';

export function ArtifactPanelHeaderLeading({
  artifactEdit,
  currentSessionId,
  editTarget,
  explainTask,
  onExplainTask,
}: {
  artifactEdit?: ArtifactEditOptions;
  currentSessionId?: string;
  editTarget?: WebShellSessionArtifact;
  explainTask?: DaemonSessionTaskWithWorkflowStatus | null;
  onExplainTask?: (task: DaemonSessionTaskWithWorkflowStatus) => void;
}) {
  const { t } = useI18n();
  const { observedState } = useSourceObservation(
    currentSessionId,
    editTarget?.id ?? '',
    editTarget?.linkedSource,
  );
  if (editTarget && artifactEdit && observedState !== 'unavailable') {
    return (
      <ArtifactEditButton
        artifact={editTarget}
        sessionId={currentSessionId}
        onEdit={artifactEdit.onEdit}
      />
    );
  }
  if (explainTask && onExplainTask) {
    return (
      <button
        type="button"
        className={styles.iconButton}
        aria-label={t('tasks.explain.aria', {
          label: explainDisplayLabel(explainTask.label),
        })}
        title={t('tasks.explain.tooltip')}
        data-testid="artifact-panel-explain"
        onClick={() => onExplainTask(explainTask)}
      >
        <CircleHelpIcon className={styles.toolbarIcon} aria-hidden />
      </button>
    );
  }
  return undefined;
}
