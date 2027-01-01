/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Badge } from '../../ui/badge';
import type { WorkerVersionDescriptor } from './personal-worker-workspace-meta';

const OUTDATED_BADGE_CLASS_NAME =
  'max-w-full border-[color-mix(in_srgb,var(--warning-color)_45%,var(--border))] text-[var(--warning-color)]';

export function WorkerVersionText({
  nodeId,
  testIdPrefix,
  version,
  className = 'max-w-full font-mono tabular-nums [overflow-wrap:anywhere]',
}: {
  readonly nodeId: string;
  readonly testIdPrefix: string;
  readonly version: WorkerVersionDescriptor;
  readonly className?: string;
}) {
  if (!version.versionLabel) return null;
  return (
    <span
      data-testid={`${testIdPrefix}-version-${nodeId}`}
      title={version.tooltip}
      className={className}
    >
      <bdi dir="ltr">{version.versionLabel}</bdi>
    </span>
  );
}

export function WorkerOutdatedBadge({
  nodeId,
  testIdPrefix,
  version,
  label,
}: {
  readonly nodeId: string;
  readonly testIdPrefix: string;
  readonly version: WorkerVersionDescriptor;
  readonly label: string;
}) {
  if (!version.outdated) return null;
  return (
    <Badge
      variant="outline"
      data-testid={`${testIdPrefix}-outdated-${nodeId}`}
      title={version.tooltip}
      className={OUTDATED_BADGE_CLASS_NAME}
    >
      {label}
    </Badge>
  );
}

export function WorkerVersionNotice({
  nodeId,
  testIdPrefix,
  version,
}: {
  readonly nodeId: string;
  readonly testIdPrefix: string;
  readonly version: WorkerVersionDescriptor;
}) {
  if (!version.outdatedNotice) return null;
  return (
    <p
      data-testid={`${testIdPrefix}-outdated-hint-${nodeId}`}
      className="text-xs text-muted-foreground [overflow-wrap:anywhere]"
    >
      {version.outdatedNotice}
    </p>
  );
}
