/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { FileTextIcon, ListChecksIcon, SparklesIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useI18n } from '../../i18n';
import styles from '../sidebar/WebShellSidebar.module.css';
import type { components } from './generated/managed-agent-api';
import type { ManagedAgentProvider } from './managed-agent-provider';

const rows = [
  ['discoveredSkills', SparklesIcon],
  ['contextFiles', FileTextIcon],
  ['rules', ListChecksIcon],
] as const;

export function ManagedWorkspaceDiscovery({
  discovery,
  workspaceId,
  cwdRelative,
}: {
  discovery: NonNullable<ManagedAgentProvider['workspaceDiscovery']>;
  workspaceId: string;
  cwdRelative: string;
}) {
  const { t } = useI18n();
  const [counts, setCounts] =
    useState<components['schemas']['WebShellWorkspaceDiscovery']>();
  useEffect(() => {
    const abort = new AbortController();
    const load = async () => {
      const result = await discovery.query(
        { workspaceId, cwdRelative },
        abort.signal,
      );
      if (!abort.signal.aborted) setCounts(result);
    };
    void load().catch(() => undefined);
    return () => {
      abort.abort();
      setCounts(undefined);
    };
  }, [discovery, workspaceId, cwdRelative]);

  return rows.map(([field, Icon]) => {
    const value = counts?.[field];
    if (value === undefined || !Number.isSafeInteger(value) || value < 0)
      return null;
    const label = t(`managed.discovery.${field}`);
    return (
      <div
        key={field}
        className={styles.sessionDetailsRow}
        aria-label={`${label}: ${value}`}
        data-web-shell-workspace-discovery={field}
      >
        <Icon size={14} aria-hidden="true" />
        <span>{label}</span>
        <span className={styles.sessionDetailsRowValue}>{value}</span>
      </div>
    );
  });
}
