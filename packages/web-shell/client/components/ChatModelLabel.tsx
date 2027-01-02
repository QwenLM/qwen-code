/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useI18n } from '../i18n';
import { compactModelLabel, getModelDisplayName } from '../utils/modelDisplay';
import {
  formatModelDividerName,
  type ModelCatalogLabelEntry,
  resolveModelLabelFromCatalog,
} from '../utils/timeline-dividers';

export function ChatModelLabel({
  modelId,
  models = [],
}: {
  modelId?: string;
  models?: readonly ModelCatalogLabelEntry[];
}) {
  const { t } = useI18n();
  const label = resolveModelLabelFromCatalog(models, modelId);
  const fullLabel = formatModelDividerName(
    modelId,
    label && getModelDisplayName(label),
  );
  if (!fullLabel || fullLabel.startsWith('qwen-route:')) return null;
  const title = `${t('agent.modelLabel')}${fullLabel}`;
  return (
    <span
      data-web-shell-chat-model=""
      className="block max-w-40 min-w-0 truncate rounded-md bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground"
      title={title}
    >
      <span className="sr-only">{title}</span>
      <bdi aria-hidden="true">{compactModelLabel(fullLabel)}</bdi>
    </span>
  );
}
