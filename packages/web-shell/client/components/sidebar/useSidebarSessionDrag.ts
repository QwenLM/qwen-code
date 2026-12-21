/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useContext,
  useRef,
  useState,
  type DragEvent,
} from 'react';
import type {
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { isSessionReferenceSource } from '../../hooks/useAtMentionSources';
import {
  SESSION_DRAG_TYPE,
  SessionDragContext,
} from '../../hooks/useComposerWorkspace.js';

const SESSION_MOVE_TYPE = 'application/x-qwen-session-move';

export function useSidebarSessionDrag(
  referencesEnabled: boolean,
  getMoveTargets: (
    session: DaemonSessionSummary,
  ) => DaemonWorkspaceCapability[],
  submitMove: (session: DaemonSessionSummary, cwd: string) => Promise<void>,
) {
  const reference = useContext(SessionDragContext);
  const moving = useRef<{
    session: DaemonSessionSummary;
    row: HTMLDivElement;
  } | null>(null);
  const [dropCwd, setDropCwd] = useState<string>();

  const sessionDragProps = useCallback(
    (session: DaemonSessionSummary, canMove: boolean) => {
      const canReference =
        referencesEnabled && reference && isSessionReferenceSource(session);
      return {
        draggable: canMove || canReference || undefined,
        'data-session-movable': canMove ? '' : undefined,
        onDragStart(event: DragEvent<HTMLDivElement>) {
          if (!canMove && !canReference) return;
          const transfer = event.dataTransfer;
          transfer.effectAllowed = canReference
            ? canMove
              ? 'copyMove'
              : 'copy'
            : 'move';
          if (canReference) {
            reference.current = session;
            transfer.setData(SESSION_DRAG_TYPE, session.sessionId);
          }
          if (canMove) {
            moving.current = { session, row: event.currentTarget };
            transfer.setData(SESSION_MOVE_TYPE, session.sessionId);
          }
        },
        onDragEnd() {
          if (reference) reference.current = null;
          moving.current = null;
          setDropCwd(undefined);
        },
      };
    },
    [reference, referencesEnabled],
  );

  function workspaceDropProps(cwd: string) {
    function handleDrag(event: DragEvent<HTMLDivElement>) {
      const source = moving.current;
      const transfer = event.dataTransfer;
      if (!source || !transfer.types.includes(SESSION_MOVE_TYPE)) return;
      event.preventDefault();
      event.stopPropagation();
      // Polling may disable Move while the row can still be dragged as a reference.
      const { row, session } = source;
      const allowed =
        row.isConnected &&
        row.hasAttribute('data-session-movable') &&
        getMoveTargets(session).some((target) => target.cwd === cwd);
      if (event.type === 'dragover') {
        transfer.dropEffect = allowed ? 'move' : 'none';
        setDropCwd(allowed ? cwd : undefined);
        return;
      }
      moving.current = null;
      setDropCwd(undefined);
      if (
        allowed &&
        transfer.getData(SESSION_MOVE_TYPE) === session.sessionId
      ) {
        void submitMove(session, cwd);
      }
    }

    return {
      'data-session-drop-active': dropCwd === cwd ? '' : undefined,
      onDragOver: handleDrag,
      onDrop: handleDrag,
      onDragLeave(event: DragEvent<HTMLDivElement>) {
        if (
          dropCwd === cwd &&
          (!(event.relatedTarget instanceof Node) ||
            !event.currentTarget.contains(event.relatedTarget))
        ) {
          setDropCwd(undefined);
        }
      },
    };
  }

  return { sessionDragProps, workspaceDropProps };
}
