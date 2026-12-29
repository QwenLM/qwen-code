import { createContext, useContext, useRef, type ReactNode } from 'react';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import type { DaemonWorkspaceContextValue } from '../daemon/workspace/types.js';

export const SESSION_DRAG_TYPE = 'application/x-qwen-session-reference';

// Browsers hide drag data until drop. Keep the source local to this shell
// so each composer can check its workspace before showing feedback.
export const SessionDragContext = createContext<{
  current: DaemonSessionSummary | null;
} | null>(null);

/**
 * Provider-agnostic workspace facts for the shared composer. The daemon
 * host bridges its workspace context into this provider; hosts without a
 * daemon leave it undefined, which hides daemon-only composer integrations
 * exactly as the optional daemon hook did before.
 */
const ComposerWorkspaceContext = createContext<
  DaemonWorkspaceContextValue | undefined
>(undefined);

export function ComposerWorkspaceProvider({
  value,
  children,
}: {
  value: DaemonWorkspaceContextValue | undefined;
  children: ReactNode;
}) {
  const sessionDrag = useRef<DaemonSessionSummary | null>(null);
  return (
    <ComposerWorkspaceContext.Provider value={value}>
      <SessionDragContext.Provider value={sessionDrag}>
        {children}
      </SessionDragContext.Provider>
    </ComposerWorkspaceContext.Provider>
  );
}

export function useOptionalComposerWorkspace():
  | DaemonWorkspaceContextValue
  | undefined {
  return useContext(ComposerWorkspaceContext);
}
