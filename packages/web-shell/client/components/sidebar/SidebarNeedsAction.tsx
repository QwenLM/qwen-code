/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDownIcon } from 'lucide-react';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { isWebShellSessionSource } from '../../constants/sessions';
import { useI18n } from '../../i18n';
import type { SessionCatalogStore } from '../../session-catalog/session-catalog-store';
import { getSessionIdentity } from '../overview/overview-model';
import { hasSessionOngoingWork } from './working-fold';

interface Props {
  store: SessionCatalogStore;
  cwds: readonly string[];
  liveStateCwds?: readonly string[];
  sessions: readonly DaemonSessionSummary[];
  canOpen: (session: DaemonSessionSummary) => boolean;
  onOpen: (session: DaemonSessionSummary) => void;
}

export function SidebarNeedsAction({
  store,
  cwds,
  liveStateCwds,
  sessions,
  canOpen,
  onOpen,
}: Props) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(true);
  const [version, setVersion] = useState(0);
  const sessionFreshnessRef = useRef<{
    store: SessionCatalogStore;
    revisions: WeakMap<DaemonSessionSummary, number>;
  } | null>(null);
  useEffect(() => {
    const refresh = () => setVersion((n) => n + 1);
    const stops = [
      store.subscribeCatalog(refresh),
      store.subscribeLiveStateErrors(refresh),
      store.subscribeWorkspaceLiveState(refresh),
      ...cwds.map((cwd) => store.subscribeLiveSessions(cwd, refresh)),
    ];
    return () => stops.forEach((stop) => stop());
  }, [store, cwds]);

  const rows = useMemo(() => {
    void version;
    const known = new Map<string, DaemonSessionSummary>();
    const allowed = new Set(cwds);
    for (const cwd of allowed) {
      for (const session of store.peekWorkspaceSessions(cwd)) {
        known.set(getSessionIdentity(session), session);
      }
    }
    const archiveRevision = store.getArchiveMarkRevision();
    if (
      !sessionFreshnessRef.current ||
      sessionFreshnessRef.current.store !== store
    ) {
      sessionFreshnessRef.current = {
        store,
        revisions: new WeakMap(),
      };
    }
    const freshness = sessionFreshnessRef.current.revisions;
    for (const session of sessions) {
      const identity = getSessionIdentity(session);
      if (!freshness.has(session)) {
        freshness.set(session, archiveRevision);
      }
      if (allowed.has(session.workspaceCwd)) known.set(identity, session);
    }
    const freshIdentities = new Set(
      sessions
        .filter((session) => allowed.has(session.workspaceCwd))
        .map((session) => getSessionIdentity(session)),
    );
    const result = [];
    for (const [id, session] of known) {
      const { workspaceCwd: cwd, sessionId } = session;
      const liveStateEnabled = store.isWorkspaceLiveStateEnabled(cwd);
      const snapshot = store.getWorkspaceLiveSessions(cwd);
      const liveCovered =
        liveStateCwds === undefined || liveStateCwds.includes(cwd);
      // Missing live rows or a failed live channel clear volatile waits and
      // retry hints, never persisted continuation evidence.
      const live = snapshot
        ? snapshot.get(sessionId)
        : liveStateEnabled
          ? undefined
          : freshIdentities.has(id) || liveCovered
            ? session
            : undefined;
      const liveUnavailable = Boolean(store.getLiveStateError(cwd)) || !live;
      if (!liveUnavailable && live?.retryStatus) continue;
      const wait = liveUnavailable
        ? undefined
        : live?.isWaitingForUserQuestion
          ? 'sidebar.userInputNeededShort'
          : live?.isWaitingForPermission
            ? 'sidebar.waitingForApprovalShort'
            : undefined;
      if (liveUnavailable) {
        if (!session.needsContinuation) continue;
      } else if (!wait) {
        if (!session.needsContinuation || hasSessionOngoingWork(session))
          continue;
        if (
          live &&
          live !== session &&
          (hasSessionOngoingWork({ ...session, ...live }) ||
            Date.parse(live.updatedAt ?? '') >
              (Date.parse(session.updatedAt ?? session.createdAt ?? '') || 0))
        )
          continue;
      }
      const archivedRevision = store.getSessionArchivedRevision(sessionId, cwd);
      const freshAfterArchive =
        freshIdentities.has(id) &&
        archivedRevision <= (freshness.get(session) ?? 0);
      if (
        !sessionId ||
        session.isArchived ||
        !isWebShellSessionSource(session.sourceType) ||
        store.isSessionDeleted(sessionId, cwd) ||
        (store.isSessionArchived(sessionId, cwd) && !freshAfterArchive) ||
        !canOpen(session)
      )
        continue;
      result.push({
        id,
        session,
        wait,
        reason: wait ?? 'sidebar.continuationNeededShort',
      });
    }
    return result.sort((a, b) => Number(!a.wait) - Number(!b.wait));
  }, [version, store, cwds, liveStateCwds, sessions, canOpen]);

  if (!rows.length) return null;
  return (
    <section
      className="mx-2 mb-1 min-w-0 shrink-0"
      aria-label={t('sidebar.needsAction')}
    >
      <button
        type="button"
        className="flex min-h-8 w-full items-center gap-1 rounded-md px-2 text-xs font-medium hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-11"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <ChevronDownIcon
          aria-hidden="true"
          className={expanded ? 'size-3' : 'size-3 -rotate-90 rtl:rotate-90'}
        />
        {t('sidebar.needsAction')}
        <span className="text-muted-foreground tabular-nums">
          {rows.length}
        </span>
      </button>
      {expanded && (
        <div className="max-h-32 overflow-y-auto">
          {rows.map(({ id, session, reason }) => {
            const title =
              session.displayName?.trim() || session.sessionId.slice(0, 8);
            const cwd = session.workspaceCwd;
            return (
              <button
                key={id}
                type="button"
                className="flex min-h-8 w-full items-center gap-2 rounded-md px-2 text-start text-xs hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-11"
                aria-label={`${t(reason)} · ${title} · ${cwd}`}
                title={`${title} · ${cwd}`}
                onClick={() => onOpen(session)}
              >
                <span className="shrink-0 text-primary">{t(reason)}</span>
                <span className="min-w-0 flex-1 truncate">{title}</span>
                <span
                  className="max-w-1/3 truncate text-muted-foreground"
                  dir="auto"
                >
                  {cwd
                    .split(/[\\/]+/)
                    .filter(Boolean)
                    .at(-1) ?? cwd}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}
