/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DaemonChannelStartupRequest,
  DaemonChannelUpsertRequest,
  DaemonRevisionRequest,
} from '@qwen-code/sdk/daemon';
import { useDaemonWorkspace } from '../DaemonWorkspaceProvider.js';
import type {
  DaemonChannelPairingActions,
  DaemonChannelQrLoginHandlers,
  DaemonChannelsResource,
  DaemonResourceOptions,
} from '../types.js';
import { useDaemonResource } from './useDaemonResource.js';

interface ChannelCatalogScope {
  workspaceCwd: string;
  catalogScope?: object;
}

interface WorkspaceChannelsResource extends DaemonChannelsResource {
  scope: ChannelCatalogScope;
}

interface DaemonChannelsOptions extends DaemonResourceOptions {
  workspaceCwd?: string;
  /**
   * Stable identity token for the current catalog authorization. Keep the same
   * reference while it is unchanged, and pass a new reference when trust,
   * workspace, or client changes. An unmemoized object retriggers autoLoad on
   * every render and never matches the stored result.
   */
  catalogScope?: object;
  /**
   * This tab's daemon-registered client id. QR-login routes use it to attribute
   * a login to the tab that created it, so a peer tab neither reattaches nor
   * cancels it. Omitted when no session is attached, which keeps the previous
   * id-less behaviour rather than sending an id the daemon would reject.
   */
  clientId?: string;
}

export function useDaemonChannels(options: DaemonChannelsOptions = {}) {
  const {
    actions,
    client,
    workspaceCwd: providerWorkspaceCwd,
  } = useDaemonWorkspace();
  const {
    workspaceCwd: requestedWorkspaceCwd,
    clientId,
    catalogScope,
    ...resourceOptions
  } = options;
  const workspaceCwd = requestedWorkspaceCwd ?? providerWorkspaceCwd;
  const usesProviderWorkspace = workspaceCwd === providerWorkspaceCwd;
  const workspaceClient = useMemo(
    () =>
      workspaceCwd && !usesProviderWorkspace
        ? client.workspaceByCwd(workspaceCwd)
        : undefined,
    [client, usesProviderWorkspace, workspaceCwd],
  );
  const enabled =
    resourceOptions.enabled !== false && workspaceCwd !== undefined;
  const [errorScopes] = useState(
    () => new WeakMap<Error, ChannelCatalogScope>(),
  );
  const loadSeqRef = useRef(0);
  const load = useCallback(async (): Promise<WorkspaceChannelsResource> => {
    if (!workspaceCwd) {
      throw new Error('Channel management requires a workspace.');
    }
    const scope = { workspaceCwd, catalogScope };
    const seq = ++loadSeqRef.current;
    try {
      const data = workspaceClient
        ? await Promise.all([
            workspaceClient.workspaceChannelTypes(),
            workspaceClient.workspaceChannels(),
          ]).then(([catalog, snapshot]) => ({ catalog, snapshot }))
        : await actions.loadChannels();
      return { ...data, scope };
    } catch (error) {
      const normalized =
        error instanceof Error ? error : new Error(String(error));
      if (seq === loadSeqRef.current) {
        errorScopes.set(normalized, scope);
      }
      throw normalized;
    }
  }, [actions, catalogScope, errorScopes, workspaceClient, workspaceCwd]);
  const resource = useDaemonResource(load, {
    ...resourceOptions,
    autoLoad: false,
    enabled,
  });
  const resourceReload = resource.reload;
  const requestedRef = useRef(false);
  const previousWorkspaceRef = useRef(workspaceCwd);
  const reload = useCallback(async () => {
    requestedRef.current = true;
    return resourceReload();
  }, [resourceReload]);
  const reloadRef = useRef(reload);
  reloadRef.current = reload;

  useEffect(() => {
    const workspaceChanged = previousWorkspaceRef.current !== workspaceCwd;
    if (
      !enabled ||
      (resourceOptions.autoLoad !== true &&
        !(workspaceChanged && requestedRef.current))
    ) {
      return;
    }
    previousWorkspaceRef.current = workspaceCwd;
    void reload();
  }, [enabled, reload, resourceOptions.autoLoad, workspaceCwd]);

  const mutate = useCallback(
    async <T>(operation: () => Promise<T>): Promise<T> => {
      const result = await operation();
      await reloadRef.current();
      return result;
    },
    [],
  );
  const createOrUpdate = useCallback(
    (name: string, request: DaemonChannelUpsertRequest) =>
      mutate(() =>
        workspaceClient
          ? workspaceClient.upsertWorkspaceChannel(name, request)
          : actions.upsertChannel(name, request),
      ),
    [actions, mutate, workspaceClient],
  );
  const remove = useCallback(
    (name: string, request: DaemonRevisionRequest) =>
      mutate(() =>
        workspaceClient
          ? workspaceClient.deleteWorkspaceChannel(name, request)
          : actions.removeChannel(name, request),
      ),
    [actions, mutate, workspaceClient],
  );
  const setStartup = useCallback(
    (name: string, request: DaemonChannelStartupRequest) =>
      mutate(() =>
        workspaceClient
          ? workspaceClient.setWorkspaceChannelStartup(name, request)
          : actions.setChannelStartup(name, request),
      ),
    [actions, mutate, workspaceClient],
  );
  const start = useCallback(
    (name: string) =>
      mutate(() =>
        workspaceClient
          ? workspaceClient.startWorkspaceChannel(name)
          : actions.startChannel(name),
      ),
    [actions, mutate, workspaceClient],
  );
  const stop = useCallback(
    (name: string) =>
      mutate(() =>
        workspaceClient
          ? workspaceClient.stopWorkspaceChannel(name)
          : actions.stopChannel(name),
      ),
    [actions, mutate, workspaceClient],
  );
  const restart = useCallback(
    (name: string) =>
      mutate(() =>
        workspaceClient
          ? workspaceClient.restartWorkspaceChannel(name)
          : actions.restartChannel(name),
      ),
    [actions, mutate, workspaceClient],
  );
  const dataScope = resource.data?.scope;
  const current =
    dataScope?.workspaceCwd === workspaceCwd &&
    dataScope?.catalogScope === catalogScope
      ? resource.data
      : undefined;
  const errorScope = resource.error && errorScopes.get(resource.error);
  const pairing = useMemo<DaemonChannelPairingActions>(
    () =>
      workspaceClient
        ? {
            list: (name) =>
              workspaceClient.workspaceChannelPairingRequests(name),
            approve: (name, code) =>
              workspaceClient.approveWorkspaceChannelPairing(name, { code }),
            approvals: (name) =>
              workspaceClient.workspaceChannelPairingApprovals(name),
            revoke: (name, request) =>
              workspaceClient.revokeWorkspaceChannelPairingApproval(
                name,
                request,
              ),
          }
        : actions.channelPairing,
    [actions.channelPairing, workspaceClient],
  );

  const qrLogin = useMemo<DaemonChannelQrLoginHandlers>(() => {
    return workspaceClient
      ? {
          start: (name) =>
            workspaceClient.startWorkspaceChannelQrLogin(name, { clientId }),
          state: (loginId) =>
            workspaceClient.workspaceChannelQrLogin(loginId, { clientId }),
          cancel: (loginId) =>
            workspaceClient.cancelWorkspaceChannelQrLogin(loginId, {
              clientId,
            }),
          release: (loginId) =>
            actions.channelQrLogin.release(loginId, clientId, workspaceCwd),
        }
      : {
          start: (name) => actions.channelQrLogin.start(name, clientId),
          state: (loginId) => actions.channelQrLogin.state(loginId, clientId),
          cancel: (loginId) => actions.channelQrLogin.cancel(loginId, clientId),
          release: (loginId) =>
            actions.channelQrLogin.release(loginId, clientId, workspaceCwd),
        };
  }, [actions.channelQrLogin, workspaceClient, clientId, workspaceCwd]);

  return {
    data: current
      ? { catalog: current.catalog, snapshot: current.snapshot }
      : undefined,
    loading: resource.loading,
    error:
      errorScope?.workspaceCwd === workspaceCwd &&
      errorScope?.catalogScope === catalogScope
        ? resource.error
        : undefined,
    reload,
    catalog: current?.catalog ?? [],
    snapshot: current?.snapshot,
    channels: current?.snapshot.instances ?? {},
    createOrUpdate,
    remove,
    setStartup,
    start,
    stop,
    restart,
    pairing,
    qrLogin,
  };
}
