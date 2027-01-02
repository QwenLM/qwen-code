/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useI18n } from '../i18n';
import { compactModelLabel } from '../utils/modelDisplay';
import { formatModelDividerName } from '../utils/timeline-dividers';

export function resolveChatModelLabel(
  modelId: string | undefined,
  models: readonly { id: string; label: string }[],
): { shortLabel: string; fullLabel: string } | null {
  if (!modelId) return null;
  const fullLabel = formatModelDividerName(
    modelId,
    models.find((model) => model.id === modelId)?.label,
  );
  if (!fullLabel || fullLabel.startsWith('qwen-route:')) return null;
  return { shortLabel: compactModelLabel(fullLabel), fullLabel };
}

export function ChatModelLabel({
  modelId,
  models,
}: {
  modelId?: string;
  models: readonly { id: string; label: string }[];
}) {
  const { t } = useI18n();
  const resolved = resolveChatModelLabel(modelId, models);
  if (!resolved) return null;
  const title = `${t('agent.modelLabel')}${resolved.fullLabel}`;
  return (
    <span
      data-web-shell-chat-model=""
      className="block max-w-40 min-w-0 truncate rounded-md bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground"
      title={title}
    >
      <span className="sr-only">{title}</span>
      <bdi aria-hidden="true">{resolved.shortLabel}</bdi>
    </span>
  );
}
