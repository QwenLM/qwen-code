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
  getSessionCatalogStore,
  markSessionCatalogDeleted,
} from '../session-catalog/session-catalog-store';
import { deriveSessionStacks } from './sidebar/session-stack';
import {
  isPermanentlyMissingSessionError,
  sessionStackEntryLabel,
} from './sidebar/SessionTreeControls';
import { sameWorkspacePath } from './dialogs/worktree-cleanup/worktree-ownership-scope';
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

function uniqueShortPrefix(
  sessionId: string,
  peerIds: readonly string[],
): string {
  for (let len = 8; len < sessionId.length; len += 4) {
    const prefix = sessionId.slice(0, len);
    if (
      !peerIds.some(
        (peer) => peer.startsWith(prefix) || prefix.startsWith(peer),
      )
    ) {
      return prefix;
    }
  }
  return sessionId;
}

/**
 * The chat header's stacked-session entry: a compact `2/3` pill that opens its
 * upstream directly or lets the user choose among multiple upstreams. It owns
 * its catalog subscription so a page refresh re-renders only this pill, not the
 * whole app shell.
 *
 * Upstreams are siblings in the current workspace. Navigation is read-only
 * when `ordinaryWorkspaces` marks the current workspace untrusted.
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
    const store = getSessionCatalogStore(client);
    const read = (): void => {
      const next = store.peekWorkspaceSessions(workspaceCwd, sessionId);
      setSessions((prev) =>
        prev.length === next.length &&
        prev.every((session, index) => session === next[index])
          ? prev
          : next,
      );
    };
    read();
    return store.subscribeCatalog(read);
  }, [client, enabled, sessionId, workspaceCwd]);
  // Callers pass an inline closure; keeping it out of the memo deps avoids
  // re-deriving the workspace's stacks on every app render.
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  // The loader restores its own state and rethrows. Surface failed jumps
  // from both the direct button and menu instead of losing the rejection.
  const openUpstream = useCallback(
    (upstream: DaemonSessionSummary, cwd: string) => {
      void Promise.resolve()
        .then(() =>
          onOpenRef.current(upstream.sessionId, cwd, upstream.artifactCount),
        )
        .catch((error: unknown) => {
          if (client && isPermanentlyMissingSessionError(error)) {
            markSessionCatalogDeleted(client, [upstream.sessionId], cwd);
          }
          onErrorRef.current?.(error);
        });
    },
    [client],
  );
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
      .map((upstream) => ({
        upstream,
        targetCwd: upstream.workspaceCwd || workspaceCwd,
        name: sessionStackEntryLabel(upstream, t('sidebar.untitledSession'))
          .replace(/\s+/g, ' ')
          .trim(),
      }));
    const targetWorkspace = ordinaryWorkspaces.find((candidate) =>
      sameWorkspacePath(candidate.cwd, workspaceCwd),
    );
    const workspaceTrusted = targetWorkspace
      ? targetWorkspace.trusted === true
      : true;
    const openableUpstreams = workspaceTrusted ? upstreams : [];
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
        ? () => openUpstream(firstOpenable.upstream, firstOpenable.targetCwd)
        : undefined,
    };
  }, [
    enabled,
    ordinaryWorkspaces,
    sessionId,
    sessions,
    t,
    workspaceCwd,
    openUpstream,
  ]);
  if (!entry) return null;
  const label = (
    <>
      <LayersIcon aria-hidden="true" />
      <span className={styles.stackEntryLabel}>{entry.short}</span>
    </>
  );
  const upstreamMenu = entry.upstreams.length > 1 && (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={styles.stackEntry}
          data-testid="chat-header-session-stack"
          aria-label={entry.title}
          title={entry.title}
        >
          {label}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="w-max min-w-48 max-w-[min(24rem,90vw)]"
      >
        {entry.upstreams.map((candidate) => {
          const peerIds = entry.upstreams
            .filter(
              (other) => other !== candidate && other.name === candidate.name,
            )
            .map((other) => other.upstream.sessionId);
          const itemLabel =
            candidate.name +
            (peerIds.length > 0
              ? ` (${uniqueShortPrefix(candidate.upstream.sessionId, peerIds)})`
              : '');
          return (
            <DropdownMenuItem
              key={candidate.upstream.sessionId}
              onSelect={() =>
                openUpstream(candidate.upstream, candidate.targetCwd)
              }
            >
              <span className="min-w-0 break-words">{itemLabel}</span>
            </DropdownMenuItem>
          );
        })}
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
      role="img"
      className={`${styles.stackEntry} ${styles.stackEntryReadOnly}`}
      data-testid="chat-header-session-stack-readonly"
      aria-label={entry.title}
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
