import { useCallback, useContext, useState, type DragEvent } from 'react';
import { createSessionReferenceTag } from './useAtMentionSources';
import type { UseComposerCoreReturn } from './useComposerCore';
import {
  SESSION_DRAG_TYPE,
  SessionDragContext,
} from './useComposerWorkspace.js';

export function useSessionReferenceDrop(
  core: UseComposerCoreReturn,
  workspaceCwd: string | undefined,
) {
  const sessionDrag = useContext(SessionDragContext);
  const [sessionDragActive, setSessionDragActive] = useState(false);
  const clearSessionDrag = useCallback(() => setSessionDragActive(false), []);

  function handleSessionDrag(event: DragEvent<HTMLDivElement>) {
    const transfer = event.dataTransfer;
    if (!transfer.types.includes(SESSION_DRAG_TYPE)) return false;
    event.preventDefault();
    event.stopPropagation();
    const source = sessionDrag?.current;
    const actions = core.workspaceActionsRef.current;
    const allowed =
      source &&
      !core.disabled &&
      !core.shellMode &&
      actions?.listSessionReferences &&
      source.workspaceCwd === workspaceCwd &&
      source.sessionId !== actions.currentSessionId;
    if (event.type === 'dragover') {
      transfer.dropEffect = allowed ? 'copy' : 'none';
      setSessionDragActive(Boolean(allowed));
    } else {
      clearSessionDrag();
      if (allowed && transfer.getData(SESSION_DRAG_TYPE) === source.sessionId) {
        core.addTags(
          [createSessionReferenceTag(source.sessionId, source.displayName)],
          { placement: 'inline', position: 'end' },
        );
        core.focus();
      }
    }
    return true;
  }

  return { sessionDragActive, clearSessionDrag, handleSessionDrag };
}
