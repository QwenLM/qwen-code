/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import { useI18n } from '../../i18n';
import type { SessionCard } from './overview-model';

export function workspaceSuffix(
  cwd: string,
  choices: readonly { cwd: string }[],
) {
  const parts = cwd.split(/[\\/]/).filter(Boolean);
  for (let depth = 1; depth < parts.length; depth++) {
    const suffix = parts.slice(-depth).join('/');
    if (
      !choices.some(
        (other) =>
          other.cwd !== cwd &&
          other.cwd.split(/[\\/]/).filter(Boolean).slice(-depth).join('/') ===
            suffix,
      )
    )
      return `…/${suffix}`;
  }
  return cwd;
}

export function supervisorNames(
  cards: ReadonlyMap<string, SessionCard>,
  missing: string[],
  stale: string,
) {
  return disambiguateNames(
    [...cards.keys(), ...missing].map((id) => {
      const label = cards.get(id)?.label ?? stale;
      return [id, label === id ? id.slice(0, 8) : label];
    }),
  );
}

export function disambiguateNames(entries: readonly [string, string][]) {
  const groups = new Map<string, string[]>();
  for (const [id, name] of entries) {
    const ids = groups.get(name) ?? [];
    ids.push(id);
    groups.set(name, ids);
  }
  const names = new Map<string, string>();
  for (const [name, ids] of groups) {
    if (ids.length === 1) {
      names.set(ids[0]!, name);
      continue;
    }
    const used = new Set<string>();
    let index = 1;
    for (const id of ids.sort()) {
      let candidate = `${name} · ${id.slice(-6)}`;
      while (groups.has(candidate) || used.has(candidate)) {
        candidate = `${name} · #${index++}`;
      }
      used.add(candidate);
      names.set(id, candidate);
    }
  }
  return names;
}

export function SupervisorIdentity({
  workspaceId,
  sessionId,
  version,
  children,
}: {
  workspaceId: string;
  sessionId?: string;
  version?: string;
  children: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 [overflow-wrap:anywhere]">
      <div className="min-w-0 flex-1">{children}</div>
      <details
        hidden={!workspaceId}
        className="min-w-0 text-xs text-muted-foreground open:basis-full"
      >
        <summary className="cursor-pointer py-2" dir="ltr">
          {t('supervisor.identityId')}
        </summary>
        <bdi>
          {workspaceId}
          {sessionId && ` / ${sessionId}`}
          {version && ` (${version})`}
        </bdi>
      </details>
    </div>
  );
}
