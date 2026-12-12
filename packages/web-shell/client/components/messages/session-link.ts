import { createContext, useContext } from 'react';

const SESSION_SCHEME = /^qwen-session:\/\//i;
const REMOTE_SESSION_SCHEME = /^qwen-remote-session:\/\//i;

export const OPEN_REMOTE_SESSION_EVENT = 'qwen:open-remote-session';

/** A session on a linked daemon, as a link or a panel names it. */
export interface RemoteSessionRequest {
  daemonLink: string;
  sessionId: string;
  workspaceId?: string;
  workspaceGeneration?: string;
  /** Known when the request comes from a panel already open on the daemon. */
  origin?: string;
  workspaceCwd?: string;
}

export function isSessionHref(href: string): boolean {
  const trimmed = href.trim();
  return SESSION_SCHEME.test(trimmed) || REMOTE_SESSION_SCHEME.test(trimmed);
}

/** `qwen-remote-session://<link>/<session>?workspace=<id>&generation=<gen>` */
export function parseRemoteSessionHref(
  href: string,
): RemoteSessionRequest | undefined {
  const rest = href.trim().replace(REMOTE_SESSION_SCHEME, '');
  const queryStart = rest.indexOf('?');
  const path = queryStart === -1 ? rest : rest.slice(0, queryStart);
  const params = new URLSearchParams(
    queryStart === -1 ? '' : rest.slice(queryStart + 1),
  );
  const [daemonLink, sessionId, ...extra] = path.split('/');
  if (!daemonLink || !sessionId || extra.length > 0) return undefined;
  try {
    return {
      daemonLink: decodeURIComponent(daemonLink),
      sessionId: decodeURIComponent(sessionId),
      workspaceId: params.get('workspace') ?? undefined,
      workspaceGeneration: params.get('generation') ?? undefined,
    };
  } catch {
    return undefined;
  }
}

export function openSessionLink(target: string): void {
  const queryStart = target.indexOf('?');
  const workspaceCwd =
    queryStart === -1
      ? undefined
      : new URLSearchParams(target.slice(queryStart + 1)).get('workspace');
  const detail = workspaceCwd
    ? {
        sessionId: target.slice(0, queryStart),
        workspaceCwd,
        source: 'session-link',
      }
    : target;
  window.dispatchEvent(new CustomEvent('qwen:open-session', { detail }));
}

export function openRemoteSession(request: RemoteSessionRequest): void {
  window.dispatchEvent(
    new CustomEvent(OPEN_REMOTE_SESSION_EVENT, { detail: request }),
  );
}

/** Opens a `qwen-session:` link on this page's daemon, or looks up a linked one. */
export function openSessionHref(href: string): void {
  const trimmed = href.trim();
  if (REMOTE_SESSION_SCHEME.test(trimmed)) {
    const request = parseRemoteSessionHref(trimmed);
    if (request) openRemoteSession(request);
    return;
  }
  openSessionLink(trimmed.replace(SESSION_SCHEME, ''));
}

/**
 * The link opener of a panel on another daemon. Its `qwen-session:` links name
 * sessions on that daemon, so they open there too; the generation is checked
 * only for the panel's own workspace, the one whose binding was verified.
 */
export function remotePanelLinkOpener(panel: {
  daemonLink: string;
  origin: string;
  workspaceCwd: string;
  workspaceGeneration?: string;
}): (href: string) => void {
  return (href) => {
    const trimmed = href.trim();
    if (!SESSION_SCHEME.test(trimmed)) {
      openSessionHref(trimmed);
      return;
    }
    const target = trimmed.replace(SESSION_SCHEME, '');
    const queryStart = target.indexOf('?');
    const sessionId = queryStart === -1 ? target : target.slice(0, queryStart);
    const workspaceCwd =
      (queryStart === -1
        ? undefined
        : new URLSearchParams(target.slice(queryStart + 1)).get('workspace')) ||
      panel.workspaceCwd;
    if (!sessionId) return;
    openRemoteSession({
      daemonLink: panel.daemonLink,
      sessionId,
      origin: panel.origin,
      workspaceCwd,
      ...(workspaceCwd === panel.workspaceCwd && panel.workspaceGeneration
        ? { workspaceGeneration: panel.workspaceGeneration }
        : {}),
    });
  };
}

/** A panel on another daemon replaces this so its links open there. */
export const SessionLinkOpenerContext =
  createContext<(href: string) => void>(openSessionHref);

export function useSessionLinkOpener(): (href: string) => void {
  return useContext(SessionLinkOpenerContext);
}
