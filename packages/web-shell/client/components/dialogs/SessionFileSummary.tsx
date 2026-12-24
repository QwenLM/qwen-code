/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionBundleSummary,
  DaemonSessionOperationArtifact,
} from '@qwen-code/sdk/daemon';
import { omittedArtifactReason } from '../../adapters/reported-artifacts';
import { useI18n } from '../../i18n';

export function SessionFileSummary({
  artifacts,
  artifactMode,
  mode,
}: {
  artifacts: readonly DaemonSessionOperationArtifact[];
  artifactMode?: DaemonSessionBundleSummary['artifactMode'];
  mode: 'preview' | 'export' | 'import';
}) {
  const { t } = useI18n();
  const imported = mode === 'import';
  const count = artifacts.filter(
    (item) => item.status === (imported ? 'restored' : 'included'),
  ).length;
  if (!artifacts.length) {
    return (
      <p className="text-xs text-muted-foreground">
        {t(
          artifactMode === 'partial'
            ? 'portable.incomplete'
            : 'portable.noFiles',
        )}
      </p>
    );
  }
  return (
    <details
      open={mode !== 'preview'}
      className="text-xs text-muted-foreground [overflow-wrap:anywhere]"
    >
      <summary className="cursor-pointer py-1 font-medium text-foreground">
        {t(imported ? 'portable.restored' : 'portable.included')} ·{' '}
        <bdi className="tabular-nums">
          {count} / {artifacts.length}
        </bdi>
      </summary>
      <ul className="space-y-1 py-1">
        {artifacts.map(({ artifactId, title, relativePath, status }, index) => (
          <li key={`${index}:${artifactId}`}>
            {relativePath && title && title !== relativePath && (
              <>
                <bdi>{title}</bdi> ·{' '}
              </>
            )}
            <bdi>{relativePath || title}</bdi>
            {status !== 'restored' && status !== 'included' && (
              <span> · {t(`portable.${omittedArtifactReason(status)}`)}</span>
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}
