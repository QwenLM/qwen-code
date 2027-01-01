/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LoaderCircleIcon } from 'lucide-react';
import type { DaemonClient, DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { SessionRow, SessionTitle } from '../../sidebar-core/SessionRow';
import { sessionMatchesSource } from './sessionSearch';
import styles from './WebShellSidebar.module.css';

type Creation = {
  key: number;
  client: DaemonClient;
  workspaceCwd: string;
  sourceType: string;
  displayName: string;
  session?: DaemonSessionSummary;
  token?: symbol;
  expectsSecondaryMeta: boolean;
  startedAt: number;
};

export interface SidebarCreations {
  rows: Creation[];
  remove: (key: number) => void;
  activeToken?: symbol;
}

function CreationSpinner({ startedAt }: { startedAt: number }) {
  const [visible, setVisible] = useState(() => Date.now() - startedAt >= 250);
  useEffect(() => {
    if (visible) return;
    const timer = setTimeout(
      () => setVisible(true),
      Math.max(0, 250 - (Date.now() - startedAt)),
    );
    return () => clearTimeout(timer);
  }, [visible, startedAt]);
  return visible ? (
    <LoaderCircleIcon
      className={styles.liveSessionSpinner}
      aria-hidden="true"
    />
  ) : null;
}

export function useSidebarCreations(
  client: DaemonClient,
  activeToken?: symbol,
) {
  const next = useRef(0);
  const [rows, setRows] = useState<Creation[]>([]);
  const remove = useCallback((key: number) => {
    setRows((current) => current.filter((row) => row.key !== key));
  }, []);
  const begin = useCallback(
    (
      workspaceCwd: string,
      sourceType: string,
      displayName: string,
      token?: symbol,
      expectsSecondaryMeta = false,
    ) => {
      const key = ++next.current;
      const row = {
        key,
        client,
        workspaceCwd,
        sourceType,
        displayName,
        token,
        expectsSecondaryMeta,
        startedAt: Date.now(),
      };
      setRows((current) => [row, ...current]);
      return {
        allocated(sessionId: string) {
          const createdAt = new Date().toISOString();
          const session = {
            sessionId,
            workspaceCwd,
            displayName,
            sourceType,
            createdAt,
            updatedAt: createdAt,
          };
          setRows((current) =>
            current.map((item) =>
              item.key === key ? { ...item, session } : item,
            ),
          );
        },
        cancel: () => remove(key),
      };
    },
    [client, remove],
  );
  useEffect(() => {
    const timers = rows.flatMap(({ session, key }) => {
      if (!session?.createdAt) return [];
      const remaining = Date.parse(session.createdAt) + 30_000 - Date.now();
      return [setTimeout(() => remove(key), remaining)];
    });
    return () => timers.forEach(clearTimeout);
  }, [rows, remove]);
  const creations = useMemo(
    () => ({
      rows: rows.filter((row) => row.client === client),
      remove,
      activeToken,
    }),
    [client, rows, remove, activeToken],
  );
  return { begin, creations };
}

export function useWorkspaceCreations(
  creations: SidebarCreations | undefined,
  workspaceCwd: string | undefined,
  source: string | undefined,
  catalog: DaemonSessionSummary[],
  detailed = false,
  touchLayout = false,
) {
  const { sessions, pending, confirmed, local } = useMemo(() => {
    const local: DaemonSessionSummary[] = [];
    const confirmed: number[] = [];
    const pending = [];
    for (const row of creations?.rows ?? []) {
      if (
        row.workspaceCwd !== workspaceCwd ||
        !sessionMatchesSource(row, source)
      ) {
        continue;
      }
      const { session, key } = row;
      const twoLineRow = touchLayout && !detailed && row.expectsSecondaryMeta;
      if (!session) {
        pending.push(
          <SessionRow
            key={key}
            pending
            active={
              row.token !== undefined && row.token === creations?.activeToken
            }
            running={false}
            className={
              detailed
                ? styles.detailedRow
                : twoLineRow
                  ? styles.sessionRowTwoLine
                  : undefined
            }
            status={<CreationSpinner startedAt={row.startedAt} />}
          >
            <SessionTitle label={row.displayName} desktop={!touchLayout} />
            <span className={styles.sessionMetaSlot} aria-hidden="true" />
            {twoLineRow && (
              <span
                className={`${styles.sessionSecondaryMeta} ${styles.sessionSecondaryMetaPlaceholder}`}
                aria-hidden="true"
              />
            )}
          </SessionRow>,
        );
      } else if (
        catalog.some(
          (item) =>
            item.sessionId === session.sessionId &&
            item.workspaceCwd === workspaceCwd,
        )
      ) {
        confirmed.push(key);
      } else {
        local.push(session);
      }
    }
    return {
      sessions: local.length ? [...local, ...catalog] : catalog,
      pending: pending.length ? pending : null,
      confirmed,
      local,
    };
  }, [catalog, creations, detailed, source, touchLayout, workspaceCwd]);
  useEffect(() => {
    for (const key of confirmed) creations?.remove(key);
  }, [creations, confirmed]);
  return { sessions, pending, local };
}

export function LivePendingRow({
  label,
  onOpen,
}: {
  label: string;
  onOpen?: () => void;
}) {
  const content = (
    <>
      <LoaderCircleIcon aria-hidden="true" />
      <span>{label}</span>
    </>
  );
  return onOpen ? (
    <button
      type="button"
      className={styles.livePendingSession}
      data-live-pending-session
      onClick={onOpen}
    >
      {content}
    </button>
  ) : (
    <div
      className={styles.livePendingSession}
      role="status"
      data-live-pending-session
    >
      {content}
    </div>
  );
}
