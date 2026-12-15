/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useState } from 'react';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import { useWorkspaceActions } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import {
  normalizePrUrlKey,
  watchPrUrlKey,
  parseAutofixPrInput,
} from '../../utils/autofixPrWatches';
import { githubEventWebUrl } from '../channels/channel-platform';
import { Button } from '../ui/button';
import type { Row } from './AutofixPrWatchesDialog';
import styles from './AutofixPrWatchesDialog.module.css';

type Load = NonNullable<ReturnType<typeof useWorkspaceActions>['listPrLinks']>;
type Snapshot = Awaited<ReturnType<Load>> & { cwd: string };
interface Group {
  key: string;
  url: string;
  rows: Row[];
  links: Array<Snapshot['links'][number] & { cwd: string }>;
  channels: Set<string>;
}

export function canonicalKey(key: string) {
  return key
    .replace(/^([^/:]+)\.(?=[:/])/, '$1')
    .replace(/^www\.github\.com\//, 'github.com/');
}

function parseObservedAt(value: string | undefined) {
  const ms = value ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : -Infinity;
}

export function usePrGroups(
  rows: Row[],
  workspaces: DaemonWorkspaceCapability[],
  refresh: ReadonlyMap<string, unknown> | undefined,
  targetUrl?: string,
) {
  const { listPrLinks } = useWorkspaceActions();
  const hasUntrusted = workspaces.some((ws) => !ws.trusted);
  const scopeKey = JSON.stringify(
    workspaces.filter((ws) => ws.trusted).map(({ id, cwd }) => [id, cwd]),
  );
  const scope = useMemo(
    () => ({
      targets: JSON.parse(scopeKey) as [string, string][],
      load: listPrLinks,
      pending: new Map<string, Promise<Awaited<ReturnType<Load>>>>(),
    }),
    [scopeKey, listPrLinks],
  );
  const [result, setResult] = useState<{
    scope: typeof scope;
    snapshots: Map<string, Snapshot>;
  }>();
  useEffect(() => () => scope.pending.clear(), [scope]);
  useEffect(() => {
    const { load, pending } = scope;
    if (!load || !refresh) return;
    for (const [id, cwd] of scope.targets) {
      if (pending.has(id)) continue;
      const request = load(cwd);
      pending.set(id, request);
      void request
        .catch(() => ({ links: [], partial: true }))
        .then((snapshot) => {
          if (pending.get(id) !== request) return;
          pending.delete(id);
          setResult((previous) => ({
            scope,
            snapshots: new Map(
              previous?.scope === scope ? previous.snapshots : undefined,
            ).set(id, { ...snapshot, cwd }),
          }));
        });
    }
  }, [scope, refresh]);
  const data = useMemo(
    () =>
      scope.targets.flatMap(([id]) =>
        result?.scope === scope ? (result.snapshots.get(id) ?? []) : [],
      ),
    [scope, result],
  );
  const grouped = useMemo(() => {
    const byKey = new Map<string, Group>();
    const group = (rawKey: string, url: string): Group => {
      const key = canonicalKey(rawKey);
      let entry = byKey.get(key);
      if (!entry) {
        entry = { key, url, rows: [], links: [], channels: new Set() };
        byKey.set(key, entry);
      }
      return entry;
    };
    for (const row of rows)
      group(watchPrUrlKey(row.watch) ?? row.key, row.watch.url).rows.push(row);
    let anyPartial = hasUntrusted;
    for (const { links, cwd, partial: incomplete } of data) {
      if (incomplete) anyPartial = true;
      for (const link of links) {
        const key = normalizePrUrlKey(link.url);
        if (key) group(key, link.url).links.push({ ...link, cwd });
        else anyPartial = true;
      }
    }
    for (const { journal, cwd } of data) {
      for (const event of journal?.events ?? []) {
        if (event.thread?.startsWith('issue:')) continue;
        const url = githubEventWebUrl(
          event,
          journal?.channelLinkMeta?.[event.channel],
        );
        const key =
          url && normalizePrUrlKey(url.replace(/\/issues\/(\d+)$/, '/pull/$1'));
        if (key)
          byKey
            .get(canonicalKey(key))
            ?.channels.add(`${event.channel} · ${cwd}`);
      }
    }
    const target =
      targetUrl && canonicalKey(normalizePrUrlKey(targetUrl) ?? '');
    const ordered = [...byKey.values()];
    if (target)
      ordered.sort(
        (a, b) => Number(b.key === target) - Number(a.key === target),
      );
    return { groups: ordered, targetKey: target || undefined, anyPartial };
  }, [rows, data, targetUrl, hasUntrusted]);
  return {
    groups: grouped.groups,
    targetKey: grouped.targetKey,
    partial: grouped.anyPartial,
    loading: !!listPrLinks && data.length < scope.targets.length,
  };
}

const prLinkCheckLabels = {
  passing: 'watchManagement.passing',
  none: 'watchManagement.none',
  failing: 'sidebar.sessionPrCiFailed',
  pending: 'sidebar.sessionPrCiPending',
} as const;

const prLinkRoleLabels = {
  review: 'prLinks.role.review',
  verify: 'prLinks.role.verify',
  fix: 'prLinks.role.fix',
} as const;

const prLinkMergeableLabels = {
  mergeable: 'prLinks.mergeable.mergeable',
  conflicting: 'prLinks.mergeable.conflicting',
  unknown: 'prLinks.unknown',
} as const;

export function PrLinkGroup({
  group,
  onOpenSession,
}: {
  group: Group;
  onOpenSession: (id: string, cwd: string) => void;
}) {
  const { t } = useI18n();
  const unknown = t('prLinks.unknown');
  const pr = parseAutofixPrInput(group.url);
  const activity = group.links
    .flatMap((link) => link.activity ?? [])
    .sort(
      (a, b) => parseObservedAt(b.observedAt) - parseObservedAt(a.observedAt),
    )[0];
  const checkText = activity?.checks
    ? t(prLinkCheckLabels[activity.checks])
    : `CI: ${unknown}`;
  const mergeableText = activity?.mergeable
    ? t(prLinkMergeableLabels[activity.mergeable])
    : unknown;
  const channels = [...group.channels].join(', ');
  return (
    <>
      {pr?.kind === 'url' && (
        <a
          className="font-medium text-primary hover:underline break-all"
          href={pr.url}
          target="_blank"
          rel="noreferrer noopener"
        >
          {group.key}
        </a>
      )}
      {group.links.length > 0 && (
        <div className={styles.description} title={activity?.observedAt}>
          {checkText} · {t('prLinks.threads')}:{' '}
          {activity?.unresolvedReviewThreads ?? unknown}
          {activity?.unresolvedReviewThreadsTruncated && '+'} ·{' '}
          {t('prLinks.conflicts')}: {mergeableText}
        </div>
      )}
      {(group.links.length > 0 || channels.length > 0) && (
        <div className={styles.hint}>
          {t('prLinks.history')}: {channels || unknown}
        </div>
      )}
      {group.links.map((link, index) => {
        // The daemon owns this enum: a role it adds later must still print
        // its own name rather than the translator's undefined fallback.
        const roleKey = link.role && prLinkRoleLabels[link.role];
        return (
          <div
            key={index}
            className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs min-w-0"
          >
            <span className="shrink-0">
              {link.kind === 'verify'
                ? t('prLinks.verify')
                : `${t('prLinks.bound')} · ${
                    roleKey ? t(roleKey) : (link.role ?? unknown)
                  }`}
            </span>
            <Button
              type="button"
              size="sm"
              variant="link"
              className="h-auto min-w-0 max-w-full shrink whitespace-normal break-all px-0 py-0.5 text-left"
              onClick={() => onOpenSession(link.sessionId, link.cwd)}
            >
              {link.cwd} · {link.sessionId}
            </Button>
          </div>
        );
      })}
    </>
  );
}
