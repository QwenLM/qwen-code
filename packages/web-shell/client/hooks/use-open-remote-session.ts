/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef } from 'react';
import { DaemonClient } from '@qwen-code/sdk/daemon';
import type { RemoteSessionTarget } from '../components/artifacts/SessionPanel';
import {
  OPEN_REMOTE_SESSION_EVENT,
  type RemoteSessionRequest,
} from '../components/messages/session-link';
import { requestToast } from '../components/ToastHost';
import { getDaemonToken } from '../config/daemon';
import { useDaemonTargetOptional } from '../config/daemon-target';
import { readRemoteConnections } from '../config/remote-connections';
import { useI18n } from '../i18n';
import { sessionTabId } from '../utils/composerTasks';

/** The workspace path a connection lists for the binding, if it does. */
async function probe(
  origin: string,
  binding: { workspaceId: string; workspaceGeneration: string },
): Promise<string | undefined> {
  const client = new DaemonClient({
    baseUrl: origin,
    token: getDaemonToken(origin),
    // An unreachable connection must not hold up the click.
    fetchTimeoutMs: 5_000,
  });
  try {
    const { workspaces } = await client.capabilities();
    return workspaces?.find(
      (workspace) =>
        workspace.id === binding.workspaceId &&
        workspace.workspaceGeneration === binding.workspaceGeneration,
    )?.cwd;
  } catch {
    return undefined;
  } finally {
    client.dispose();
  }
}

/**
 * The connection that serves a workspace binding, asked fresh: a
 * session id alone never decides, and a cached list may predate a
 * re-registration. The first match answers; only a miss waits for every
 * connection.
 */
export function findRemoteSessionTarget(
  binding: { workspaceId: string; workspaceGeneration: string },
  origins: readonly string[],
): Promise<{ origin: string; workspaceCwd: string } | undefined> {
  return new Promise((resolve) => {
    let pending = origins.length;
    if (pending === 0) resolve(undefined);
    for (const origin of origins) {
      void probe(origin, binding).then((workspaceCwd) => {
        pending -= 1;
        if (workspaceCwd !== undefined) resolve({ origin, workspaceCwd });
        else if (pending === 0) resolve(undefined);
      });
    }
  });
}

/** The page's side panel, as the chip toggle reads it. */
export interface SessionPanelState {
  openRef: { readonly current: boolean };
  activeTabIdRef: { readonly current: string | null | undefined };
  close: () => void;
}

/**
 * Opens a session that a linked daemon runs, over this browser's own
 * connection to it, or reports that no connection serves it. A chip calls
 * it; session links reach it as an event.
 */
export function useOpenRemoteSession(
  open: (task: {
    sessionId: string;
    workspaceCwd: string;
    label: string;
    daemonLink: string;
    remote: RemoteSessionTarget;
  }) => void,
  panel: SessionPanelState,
  // App builds this hook in its own body, above the I18nProvider it returns, so
  // the context translator there is still the identity default. A caller that
  // owns a real translator passes it in; the notice must not render a raw key.
  translate?: (key: string, vars?: Record<string, string | number>) => string,
) {
  const { t: contextT } = useI18n();
  const t = translate ?? contextT;
  const daemonTarget = useDaemonTargetOptional();
  const panelRef = useRef(panel);
  panelRef.current = panel;
  const latestLookupIdRef = useRef(0);
  useEffect(
    () => () => {
      latestLookupIdRef.current += 1;
    },
    [],
  );
  const openRemote = useCallback(
    (
      request: Omit<RemoteSessionRequest, 'daemonLink'> & {
        daemonLink?: string;
        label?: string;
      },
      toggle = false,
      options?: { beforeOpen?: () => void; isCurrent?: () => boolean },
    ) => {
      const { daemonLink, sessionId, workspaceId, workspaceGeneration } =
        request;
      if (!daemonLink || options?.isCurrent?.() === false) return;
      const label = request.label ?? '';
      const shownTabId = () =>
        panelRef.current.openRef.current
          ? panelRef.current.activeTabIdRef.current
          : null;
      // A toggling chip closes its panel only when the session it resolves
      // to is still the tab in view; the tab id depends on the resolution.
      const toggleTabId = toggle ? shownTabId() : null;
      const onOpen: typeof open = (resolved) => {
        if (
          toggleTabId &&
          toggleTabId === sessionTabId(resolved) &&
          shownTabId() === toggleTabId
        ) {
          panelRef.current.close();
        } else {
          options?.beforeOpen?.();
          open(resolved);
        }
      };
      // From a panel already open on that daemon.
      if (request.origin) {
        if (request.workspaceCwd) {
          latestLookupIdRef.current += 1;
          onOpen({
            sessionId,
            workspaceCwd: request.workspaceCwd,
            label,
            daemonLink,
            remote: { daemonLink, origin: request.origin, workspaceGeneration },
          });
        }
        return;
      }
      const lookupId = ++latestLookupIdRef.current;
      const reachableOrigins = [
        ...readRemoteConnections(),
        window.location.origin,
      ].filter((origin) => daemonTarget?.coversOrigin(origin) === true);
      void (
        workspaceId && workspaceGeneration
          ? findRemoteSessionTarget(
              { workspaceId, workspaceGeneration },
              reachableOrigins,
            )
          : Promise.resolve(undefined)
      ).then((match) => {
        if (
          latestLookupIdRef.current !== lookupId ||
          options?.isCurrent?.() === false
        ) {
          return;
        }
        if (!match) {
          requestToast(
            'info',
            t('send.remoteSessionUnavailable', { name: daemonLink }),
          );
          return;
        }
        onOpen({
          sessionId,
          workspaceCwd: match.workspaceCwd,
          label,
          daemonLink,
          remote: { daemonLink, origin: match.origin, workspaceGeneration },
        });
      });
    },
    [daemonTarget, open, t],
  );
  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail as
        | Partial<RemoteSessionRequest>
        | undefined;
      if (
        typeof detail?.daemonLink === 'string' &&
        typeof detail.sessionId === 'string'
      ) {
        openRemote(detail as RemoteSessionRequest);
      }
    };
    window.addEventListener(OPEN_REMOTE_SESSION_EVENT, handler);
    return () => window.removeEventListener(OPEN_REMOTE_SESSION_EVENT, handler);
  }, [openRemote]);
  return openRemote;
}

export interface SubSessionPanelTarget {
  sessionId: string;
  workspaceCwd: string;
  label: string;
  daemonLink?: string;
  workspaceId?: string;
  workspaceGeneration?: string;
}

/**
 * Routes a sub-session overview open-in-panel request to either the linked
 * daemon opener or the local side-panel opener.
 */
export function useOpenSubSessionInPanel(
  openRemote: ReturnType<typeof useOpenRemoteSession>,
  openLocal: (task: {
    sessionId: string;
    workspaceCwd: string;
    label: string;
  }) => boolean | void,
) {
  return useCallback(
    (
      target: SubSessionPanelTarget,
      options?: { onOpened?: () => void; isCurrent?: () => boolean },
    ) => {
      if (target.daemonLink) {
        const request = {
          daemonLink: target.daemonLink,
          sessionId: target.sessionId,
          workspaceCwd: target.workspaceCwd,
          ...(target.workspaceId ? { workspaceId: target.workspaceId } : {}),
          ...(target.workspaceGeneration
            ? { workspaceGeneration: target.workspaceGeneration }
            : {}),
          label: target.label,
        };
        if (options) {
          openRemote(request, false, {
            beforeOpen: options.onOpened,
            isCurrent: options.isCurrent,
          });
        } else {
          openRemote(request);
        }
        return;
      }
      const opened = openLocal({
        sessionId: target.sessionId,
        workspaceCwd: target.workspaceCwd,
        label: target.label,
      });
      if (opened !== false) options?.onOpened?.();
    },
    [openRemote, openLocal],
  );
}
