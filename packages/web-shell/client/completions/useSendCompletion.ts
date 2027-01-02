/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DaemonClient,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import type {
  ManagedAgentProvider,
  ManagedAgentWorkspace,
} from '../components/managed/managed-agent-provider';
import type { PersonalWorkerCatalogValue } from '../components/managed/compute-nodes/PersonalWorkerCatalogProvider';
import { isPersonalWorkerWorkspaceId } from '../components/managed/compute-nodes/personal-worker-workspace-meta';
import type { useTranslator } from '../i18n';
import { useSessionCatalogQuery } from '../session-catalog/session-catalog-hooks';
import type { SendRefusalKey } from '../send-refusal-messages';
import { resolveSendWorkspace } from '../utils/sendCommand';
import {
  createSendArgumentCompleter,
  resolveSendCompletionCwd,
  sendSessionChoices,
  sendWorkspaceChoices,
  type SendCompletionChoice,
} from './sendCompletion';

type Catalog = Pick<
  PersonalWorkerCatalogValue,
  'nodes' | 'workspaces' | 'error' | 'supported'
>;
type Binding = NonNullable<ManagedAgentProvider['workspaceBinding']>;

export async function listSendTargets(
  binding: Binding,
  clientId: string,
  signal: AbortSignal,
) {
  const rows = new Map<string, ManagedAgentWorkspace>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await binding.list({ clientId, cursor, limit: 50, signal });
    signal.throwIfAborted();
    if (!page.supported) return [];
    const fallback = page.defaultWorkspace;
    if (fallback && !rows.has(fallback.workspaceId))
      rows.set(fallback.workspaceId, fallback);
    for (const row of page.data) rows.set(row.workspaceId, row);
    cursor = page.nextCursor;
    if (cursor) {
      if (seen.has(cursor) || seen.size >= 99)
        throw new Error('Invalid workspace pagination');
      seen.add(cursor);
    }
  } while (cursor);
  return [...rows.values()];
}

export function managedChoices(
  rows: ManagedAgentWorkspace[],
  catalog: Catalog,
  source: string,
): SendCompletionChoice[] {
  const choices: SendCompletionChoice[] = [];
  for (const row of rows) {
    const id = row.workspaceId;
    if (
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id) ||
      row.state?.toUpperCase() !== 'ACTIVE' ||
      row.canCreateSession !== true ||
      row.capabilities?.blocked
    )
      continue;
    const record = catalog.workspaces.find((item) => item.workspaceId === id);
    let nodeLabel = '';
    if (record || isPersonalWorkerWorkspaceId(id)) {
      const node = catalog.nodes.find((item) => item.nodeId === record?.nodeId);
      if (
        !record ||
        catalog.error ||
        catalog.supported !== true ||
        node?.status !== 'ACTIVE' ||
        node.onlineState !== 'ONLINE' ||
        !node.online ||
        node.draining
      )
        continue;
      nodeLabel = ` · ${node.displayName || node.nodeId}`;
      if (node.displayName && node.displayName !== node.nodeId)
        nodeLabel += ` (${node.nodeId})`;
    }
    choices.push({
      value: `managed:${id}`,
      label: `${source} · ${row.displayName || id}${nodeLabel} · ${id}`,
    });
  }
  return choices;
}

export function useSendCompletion(
  client: DaemonClient,
  workspaces: DaemonWorkspaceCapability[],
  cwd: string | undefined,
  sessionId: string | undefined,
  clientId: string | undefined,
  locked: string | undefined,
  allowDaemon: boolean,
  provider: ManagedAgentProvider | undefined,
  catalog: Catalog,
  t: ReturnType<typeof useTranslator>,
  refusal: (key: SendRefusalKey) => string,
) {
  const [target, setTarget] = useState<string>();
  const { page } = useSessionCatalogQuery(
    client,
    target
      ? {
          routeKind: 'qualified',
          workspaceCwd: target,
          options: { archiveState: 'active' },
        }
      : undefined,
    { autoLoad: true },
  );
  const sessions = page?.sessions;
  const caller = JSON.stringify([cwd, sessionId]);
  const scope = useMemo(
    () => ({ caller, provider, client, clientId }),
    [caller, provider, client, clientId],
  );
  const current = useRef(scope);
  current.current = scope;
  const workers = useRef(catalog);
  workers.current = catalog;
  const picked = useRef(new Map<string, Map<string, typeof scope>>());
  const checking = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => checking.current?.abort(), [scope]);
  const isCurrentSend = useCallback(() => current.current === scope, [scope]);
  const [request, setRequest] = useState<typeof scope>();
  const [result, setResult] = useState<{
    scope: typeof scope;
    rows?: ManagedAgentWorkspace[];
  }>();
  const binding = provider?.workspaceBinding;
  const trackSendCompletionTarget = useCallback(
    (text: string) => {
      if (!text && current.current === scope)
        picked.current.delete(scope.caller);
      setTarget(
        cwd
          ? resolveSendCompletionCwd(text, workspaces, cwd, locked)
          : undefined,
      );
      setRequest(
        binding && /^\/send[^\S\r\n]+--workspace[^\S\r\n]+\S*$/.test(text)
          ? scope
          : undefined,
      );
    },
    [binding, cwd, locked, scope, workspaces],
  );
  useEffect(() => {
    setResult(undefined);
    if (!binding || request !== scope) return;
    const controller = new AbortController();
    void listSendTargets(binding, clientId ?? '', controller.signal).then(
      (rows) => {
        if (!controller.signal.aborted) setResult({ scope, rows });
      },
      () => {
        if (!controller.signal.aborted) setResult({ scope });
      },
    );
    return () => controller.abort();
  }, [binding, clientId, request, scope]);
  const sendArgumentCompleter = useMemo(() => {
    if (!cwd) return undefined;
    const choices =
      request === scope && result?.scope === scope && result.rows
        ? managedChoices(result.rows, catalog, t('managed.managedMode'))
        : [];
    return createSendArgumentCompleter({
      allowDaemon,
      workspaces: sendWorkspaceChoices(workspaces, locked),
      managed: choices,
      managedStatus:
        request !== scope || choices.length
          ? undefined
          : result?.scope !== scope
            ? t('managed.loading')
            : result.rows
              ? refusal('managedUnavailable')
              : t('managed.workspaceLoadFailed'),
      pickManaged(value) {
        if (!provider || scope !== current.current) return false;
        const draft =
          picked.current.get(caller) ?? new Map<string, typeof scope>();
        draft.set(value, scope);
        picked.current.set(caller, draft);
        return true;
      },
      currentWorkspaceCwd: cwd,
      resolveWorkspace: (value) => resolveSendWorkspace(workspaces, value),
      sessionsFor: (value) =>
        value === target ? sendSessionChoices(sessions, sessionId) : undefined,
      optionDetail: (option) =>
        t(
          option === '--daemon'
            ? 'send.option.daemon'
            : option === '--workspace'
              ? 'send.option.workspace'
              : 'send.option.sessionId',
        ),
    });
  }, [
    allowDaemon,
    caller,
    catalog,
    cwd,
    locked,
    provider,
    request,
    result,
    scope,
    sessionId,
    sessions,
    t,
    refusal,
    target,
    workspaces,
  ]);
  const checkManagedTarget = useCallback(
    async (value: string) => {
      if (scope !== current.current) return false;
      const selected = picked.current.get(caller)?.get(value);
      if (!selected) return true;
      if (
        !binding ||
        selected.provider !== provider ||
        selected.client !== client ||
        selected.clientId !== clientId
      )
        return false;
      const controller = new AbortController();
      checking.current = controller;
      const rows = await listSendTargets(
        binding,
        clientId ?? '',
        controller.signal,
      );
      return (
        scope === current.current &&
        managedChoices(rows, workers.current, '').some(
          (choice) => choice.value === value,
        )
      );
    },
    [binding, caller, client, clientId, provider, scope],
  );
  return {
    sendArgumentCompleter,
    trackSendCompletionTarget,
    checkManagedTarget,
    isCurrentSend,
  };
}
