import { useEffect, useMemo, useRef, useState } from 'react';
import type { DaemonClient, DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { LayersIcon } from 'lucide-react';
import { useI18n } from '../i18n';
import {
  peekSessionCatalogWorkspaceSessions,
  subscribeSessionCatalogWorkspacePages,
} from '../session-catalog/session-catalog-store';
import { deriveSessionStacks } from './sidebar/session-stack';
import { sessionStackEntryLabel } from './sidebar/SessionTreeControls';
import styles from './ChatContextHeader.module.css';

export interface SessionStackHeaderEntryProps {
  enabled: boolean;
  client: DaemonClient | undefined;
  sessionId: string | undefined;
  workspaceCwd: string | undefined;
  ordinaryWorkspaces: ReadonlyArray<{ cwd: string; trusted: boolean }>;
  onOpen: (
    sessionId: string,
    workspaceCwd: string | undefined,
    artifactCount?: number,
  ) => Promise<unknown> | void;
  onError?: (error: unknown) => void;
}

/**
 * The chat header's stacked-session entry: a compact `2/3` pill that jumps to
 * the session this one builds on. It owns its catalog subscription so a page
 * refresh re-renders only this pill, not the whole app shell.
 *
 * The cached page is workspace-scoped, so an upstream is always a sibling in
 * the workspace the session already runs in; the only navigation gate left is
 * the parent breadcrumb's trust rule. An untrusted workspace keeps the
 * position visible as a read-only pill, and so does the bottom of a stack,
 * which has no upstream to open.
 */
export function SessionStackHeaderEntry({
  enabled,
  client,
  sessionId,
  workspaceCwd,
  ordinaryWorkspaces,
  onOpen,
  onError,
}: SessionStackHeaderEntryProps) {
  const { t } = useI18n();
  const [sessions, setSessions] = useState<readonly DaemonSessionSummary[]>([]);
  useEffect(() => {
    if (!enabled || !client || !workspaceCwd || !sessionId) {
      setSessions([]);
      return;
    }
    const read = (): void => {
      setSessions(
        peekSessionCatalogWorkspaceSessions(client, workspaceCwd, sessionId),
      );
    };
    read();
    return subscribeSessionCatalogWorkspacePages(client, workspaceCwd, read);
  }, [client, enabled, sessionId, workspaceCwd]);
  // Callers pass an inline closure; keeping it out of the memo deps avoids
  // re-deriving the workspace's stacks on every app render.
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const entry = useMemo(() => {
    if (!enabled || !sessionId || !workspaceCwd) return undefined;
    const stack = deriveSessionStacks(sessions).get(sessionId);
    if (!stack) return undefined;
    const short = `${stack.stackPosition}/${stack.stackSize}`;
    const positionLabel = t('sidebar.sessionStackPosition', {
      position: stack.stackPosition,
      count: stack.stackSize,
    });
    const upstreamId = stack.upstreamSessionIds[0];
    const upstream = upstreamId
      ? sessions.find((candidate) => candidate.sessionId === upstreamId)
      : undefined;
    if (!upstream) return { short, title: positionLabel };
    const targetCwd = upstream.workspaceCwd || workspaceCwd;
    const targetWorkspace = ordinaryWorkspaces.find(
      (candidate) => candidate.cwd === targetCwd,
    );
    if (targetWorkspace && !targetWorkspace.trusted) {
      return { short, title: positionLabel };
    }
    const name = sessionStackEntryLabel(upstream, t('sidebar.untitledSession'));
    return {
      short,
      title: `${positionLabel} · ${t('chatHeader.openStackUpstream', { name })}`,
      // The loader restores its own state and rethrows, so an unobserved call
      // leaves a stale member click with no visible result. Same wrapper the
      // parent breadcrumb uses.
      onOpen: () => {
        void Promise.resolve()
          .then(() =>
            onOpenRef.current(
              upstream.sessionId,
              targetCwd,
              upstream.artifactCount,
            ),
          )
          .catch((error: unknown) => {
            onErrorRef.current?.(error);
          });
      },
    };
  }, [enabled, ordinaryWorkspaces, sessionId, sessions, t, workspaceCwd]);
  if (!entry) return null;
  const label = (
    <>
      <LayersIcon aria-hidden="true" />
      <span className={styles.stackEntryLabel}>{entry.short}</span>
    </>
  );
  return entry.onOpen ? (
    <button
      type="button"
      className={styles.stackEntry}
      data-testid="chat-header-session-stack"
      aria-label={entry.title}
      title={entry.title}
      onClick={entry.onOpen}
    >
      {label}
    </button>
  ) : (
    <span
      className={`${styles.stackEntry} ${styles.stackEntryReadOnly}`}
      data-testid="chat-header-session-stack-readonly"
      title={entry.title}
    >
      {label}
    </span>
  );
}

/** Keeps the chat header call site concise inside App.tsx. */
export function renderSessionStackHeaderEntry(
  enabled: boolean,
  client: DaemonClient | undefined,
  connection: { sessionId?: string; workspaceCwd?: string },
  ordinaryWorkspaces: ReadonlyArray<{ cwd: string; trusted: boolean }>,
  loadSession: (
    sessionId: string,
    workspaceCwd: string | undefined,
    sessionContext?: undefined,
    artifactCount?: number,
  ) => Promise<unknown> | void,
  onError?: (error: unknown) => void,
) {
  return (
    <SessionStackHeaderEntry
      enabled={enabled}
      client={client}
      sessionId={connection.sessionId}
      workspaceCwd={connection.workspaceCwd}
      ordinaryWorkspaces={ordinaryWorkspaces}
      onOpen={(id, cwd, n) => loadSession(id, cwd, undefined, n)}
      onError={onError}
    />
  );
}
