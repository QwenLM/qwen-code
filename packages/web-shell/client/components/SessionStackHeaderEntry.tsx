import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DaemonClient, DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { LayersIcon } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from './ui/dropdown-menu';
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
 * The chat header's stacked-session entry: a compact `2/3` pill that opens its
 * upstream directly or lets the user choose among multiple upstreams. It owns
 * its catalog subscription so a page refresh re-renders only this pill, not the
 * whole app shell.
 *
 * The cached page is workspace-scoped, so an upstream is always a sibling in
 * the workspace the session already runs in. Untrusted upstream workspaces are
 * excluded from navigation; if none remain accessible, the position stays
 * visible as a read-only pill.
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
  const [menuOpen, setMenuOpen] = useState(false);
  const entry = useMemo(() => {
    if (!enabled || !sessionId || !workspaceCwd) return undefined;
    const stack = deriveSessionStacks(sessions).get(sessionId);
    if (!stack) return undefined;
    const short = `${stack.stackPosition}/${stack.stackSize}`;
    const positionLabel = t('sidebar.sessionStackPosition', {
      position: stack.stackPosition,
      count: stack.stackSize,
    });
    const upstreams = stack.upstreamSessionIds
      .map((id) => sessions.find((candidate) => candidate.sessionId === id))
      .filter(
        (candidate): candidate is DaemonSessionSummary =>
          candidate !== undefined,
      )
      .map((upstream) => {
        const targetCwd = upstream.workspaceCwd || workspaceCwd;
        const targetWorkspace = ordinaryWorkspaces.find(
          (candidate) => candidate.cwd === targetCwd,
        );
        const trusted = !targetWorkspace || targetWorkspace.trusted;
        return {
          upstream,
          targetCwd,
          trusted,
          name: sessionStackEntryLabel(upstream, t('sidebar.untitledSession')),
        };
      });
    const openableUpstreams = upstreams.filter(
      (candidate) => candidate.trusted,
    );
    const firstOpenable = openableUpstreams[0];
    return {
      short,
      title:
        openableUpstreams.length > 1
          ? `${positionLabel} · ${t('chatHeader.chooseStackUpstream')}`
          : firstOpenable
            ? `${positionLabel} · ${t('chatHeader.openStackUpstream', {
                name: firstOpenable.name,
              })}`
            : positionLabel,
      upstreams: openableUpstreams,
      onOpen: firstOpenable
        ? () => {
            void Promise.resolve()
              .then(() =>
                onOpenRef.current(
                  firstOpenable.upstream.sessionId,
                  firstOpenable.targetCwd,
                  firstOpenable.upstream.artifactCount,
                ),
              )
              .catch((error: unknown) => {
                onErrorRef.current?.(error);
              });
          }
        : undefined,
    };
  }, [enabled, ordinaryWorkspaces, sessionId, sessions, t, workspaceCwd]);
  const openUpstream = useCallback(
    (candidate: { upstream: DaemonSessionSummary; targetCwd: string }) => {
      void Promise.resolve()
        .then(() =>
          onOpenRef.current(
            candidate.upstream.sessionId,
            candidate.targetCwd,
            candidate.upstream.artifactCount,
          ),
        )
        .catch((error: unknown) => {
          onErrorRef.current?.(error);
        });
    },
    [],
  );
  if (!entry) return null;
  const label = (
    <>
      <LayersIcon aria-hidden="true" />
      <span className={styles.stackEntryLabel}>{entry.short}</span>
    </>
  );
  const upstreamMenu = entry.upstreams.length > 1 && (
    <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={styles.stackEntry}
          data-testid="chat-header-session-stack"
          aria-label={entry.title}
          title={entry.title}
          onClick={() => setMenuOpen(true)}
        >
          {label}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-48">
        {entry.upstreams.map((candidate) => (
          <DropdownMenuItem
            key={candidate.upstream.sessionId}
            disabled={!candidate.trusted}
            onSelect={() => openUpstream(candidate)}
          >
            {candidate.name}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
  if (upstreamMenu) return upstreamMenu;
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
