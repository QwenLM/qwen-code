/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import type {
  ManagedAgentProvider,
  ManagedAgentWorkspace,
  ManagedRuntimeNode,
} from './managed-agent-provider';
import {
  deterministicWorkspaceImportKey,
  normalizeLocalWorkspacePath,
  notifyManagedWorkspaceRefresh,
  readStoredManagedImportLinks,
  resolveLiveImportedWorkspaceId,
  stableDisplayNameForLocalPath,
  writeStoredManagedImportLink,
  type StoredManagedImportLink,
} from './local-workspace-managed-import-state';

const REGISTRATION_POLL_INTERVAL_MS = 300;
const REGISTRATION_POLL_MAX_ATTEMPTS = 60;

export type LocalWorkspaceManagedActionState = 'open' | 'import' | 'importing';

export interface ManagedWorkspaceImportSidebarActions {
  readonly getMenuAction: (ws: DaemonWorkspaceCapability) =>
    | {
        openInManaged: () => void;
        openInManagedState: LocalWorkspaceManagedActionState;
      }
    | undefined;
  readonly onOpenDialog: () => void;
}

export interface LocalWorkspaceManagedImportResult {
  status: 'imported' | 'reused' | 'failed' | 'restore-pending';
  workspaceId?: string;
  error?: string;
}

export interface LocalWorkspaceRestorePrompt {
  readonly id: string;
  readonly binding: Pick<
    NonNullable<ManagedAgentProvider['workspaceBinding']>,
    'listRemovedWorkspaces' | 'restoreWorkspace'
  >;
  readonly match?: {
    localPath: string;
    data: Array<{ workspaceId: string; displayName: string }>;
  };
  readonly storageRemoved?: boolean;
  readonly preferredWorkspaceId?: string;
  readonly onRestored: (workspace: ManagedAgentWorkspace) => void;
  readonly onClose: () => void;
}

export interface LocalWorkspaceManagedImportController {
  readonly enabled: boolean;
  readonly clientId: string;
  readonly importableWorkspaces: readonly DaemonWorkspaceCapability[];
  readonly restorePrompt?: LocalWorkspaceRestorePrompt;
  readonly getActionState: (
    cwd: string,
  ) => LocalWorkspaceManagedActionState | undefined;
  readonly getImportedWorkspaceId: (cwd: string) => string | undefined;
  readonly getError: (cwd: string) => string | undefined;
  readonly openOrImportWorkspace: (
    ws: DaemonWorkspaceCapability,
    options?: { navigate?: boolean },
  ) => Promise<LocalWorkspaceManagedImportResult>;
  readonly importWorkspaces: (
    workspaces: readonly DaemonWorkspaceCapability[],
  ) => Promise<{
    imported: number;
    reused: number;
    failed: number;
  }>;
}

function isAbsoluteLocalPath(rawPath: string | undefined): boolean {
  const trimmed = rawPath?.trim() ?? '';
  return trimmed.startsWith('/') || /^[A-Za-z]:[/\\]/u.test(trimmed);
}

function isEligibleLocalWorkspace(ws: DaemonWorkspaceCapability): boolean {
  return Boolean(ws.trusted && !ws.ssh && isAbsoluteLocalPath(ws.cwd));
}

function selectRegistrationNode(
  nodes: readonly ManagedRuntimeNode[],
): ManagedRuntimeNode | undefined {
  return nodes[0];
}

function waitMs(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function useLocalWorkspaceManagedImport({
  managedAgentProvider,
  managedWorkspaces,
  managedCatalogLoaded,
  localWorkspaces,
  onSelectManagedWorkspace,
  onToast,
  translate,
}: {
  managedAgentProvider?: ManagedAgentProvider;
  managedWorkspaces: readonly ManagedAgentWorkspace[];
  managedCatalogLoaded: boolean;
  localWorkspaces: readonly DaemonWorkspaceCapability[];
  onSelectManagedWorkspace: (workspaceId: string) => void;
  onToast?: (
    message: string,
    variant?: 'default' | 'success' | 'error',
  ) => void;
  translate?: (key: string, vars?: Record<string, string | number>) => string;
}): LocalWorkspaceManagedImportController {
  const storageKey = managedAgentProvider?.storageKey;
  const binding = managedAgentProvider?.workspaceBinding;
  const clientId = useMemo(
    () =>
      `local-import-${typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : Math.random().toString(36).slice(2)}`,
    [],
  );

  const [links, setLinks] = useState<Record<string, StoredManagedImportLink>>(
    () => readStoredManagedImportLinks(storageKey),
  );
  const [sessionImportedIds, setSessionImportedIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [canImportLocalDir, setCanImportLocalDir] = useState(false);
  const [canRestoreList, setCanRestoreList] = useState(false);
  const [registrationNodes, setRegistrationNodes] = useState<
    readonly ManagedRuntimeNode[]
  >([]);
  const [importingPaths, setImportingPaths] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [errorsByPath, setErrorsByPath] = useState<
    Readonly<Record<string, string>>
  >({});
  const [restorePrompt, setRestorePrompt] =
    useState<LocalWorkspaceRestorePrompt>();

  const linksRef = useRef(links);
  linksRef.current = links;
  const sessionImportedIdsRef = useRef(sessionImportedIds);
  sessionImportedIdsRef.current = sessionImportedIds;
  const sessionImportCatalogRef = useRef<
    readonly ManagedAgentWorkspace[] | undefined
  >(undefined);
  const managedWorkspacesRef = useRef(managedWorkspaces);
  managedWorkspacesRef.current = managedWorkspaces;
  const catalogLoadedRef = useRef(managedCatalogLoaded);
  catalogLoadedRef.current = managedCatalogLoaded;
  const inFlightRef = useRef(new Set<string>());
  const promptSeq = useRef(0);
  const lifecycleAbortRef = useRef<AbortController | undefined>(undefined);

  useEffect(() => {
    const controller = new AbortController();
    const inFlight = inFlightRef.current;
    lifecycleAbortRef.current = controller;
    setLinks(readStoredManagedImportLinks(storageKey));
    setSessionImportedIds(new Set());
    sessionImportCatalogRef.current = undefined;
    setErrorsByPath({});
    setImportingPaths(new Set());
    setRestorePrompt(undefined);
    return () => {
      controller.abort();
      inFlight.clear();
      if (lifecycleAbortRef.current === controller) {
        lifecycleAbortRef.current = undefined;
      }
    };
  }, [storageKey]);

  useEffect(() => {
    setCanImportLocalDir(false);
    setCanRestoreList(false);
    setRegistrationNodes([]);
    if (!binding) return;
    const abort = new AbortController();
    const probeRegistrationNodes = () => {
      if (!binding.registration) return;
      void Promise.resolve()
        .then(() =>
          binding.registration!.listNodes({
            clientId,
            signal: abort.signal,
          }),
        )
        .then((page) => {
          if (abort.signal.aborted) return;
          setRegistrationNodes(
            page?.supported && Array.isArray(page.data) ? page.data : [],
          );
        })
        .catch(() => {
          if (!abort.signal.aborted) setRegistrationNodes([]);
        });
    };
    void Promise.resolve()
      .then(() => binding.list({ clientId, limit: 1, signal: abort.signal }))
      .then((page) => {
        if (abort.signal.aborted) return;
        const canImport = Boolean(
          page?.canImportLocalDirectory &&
            typeof binding.createWorkspace === 'function',
        );
        setCanImportLocalDir(canImport);
        setCanRestoreList(Boolean(page?.canRestoreWorkspace));
        if (!canImport) probeRegistrationNodes();
      })
      .catch(() => {
        if (abort.signal.aborted) return;
        setCanImportLocalDir(false);
        setCanRestoreList(false);
        probeRegistrationNodes();
      });
    return () => abort.abort();
  }, [binding, clientId]);

  const enabled = Boolean(
    binding && (canImportLocalDir || registrationNodes.length > 0),
  );

  const importableWorkspaces = useMemo(
    () => localWorkspaces.filter(isEligibleLocalWorkspace),
    [localWorkspaces],
  );
  const eligiblePaths = useMemo(
    () =>
      new Set(
        importableWorkspaces.map((ws) => normalizeLocalWorkspacePath(ws.cwd)),
      ),
    [importableWorkspaces],
  );

  const resolveExistingId = useCallback(
    (
      cwd: string,
      currentLinks: Record<string, StoredManagedImportLink>,
      currentManaged: readonly ManagedAgentWorkspace[],
      currentLoaded: boolean,
      currentSessionIds: ReadonlySet<string>,
    ): string | undefined => {
      const normalized = normalizeLocalWorkspacePath(cwd);
      const liveId = resolveLiveImportedWorkspaceId(
        normalized,
        currentLinks,
        currentManaged,
        currentLoaded,
      );
      if (liveId) return liveId;
      const linkedId = normalized
        ? currentLinks[normalized]?.workspaceId
        : undefined;
      return linkedId &&
        sessionImportCatalogRef.current === currentManaged &&
        currentSessionIds.has(linkedId)
        ? linkedId
        : undefined;
    },
    [],
  );

  const getImportedWorkspaceId = useCallback(
    (cwd: string): string | undefined =>
      resolveExistingId(
        cwd,
        links,
        managedWorkspaces,
        managedCatalogLoaded,
        sessionImportedIds,
      ),
    [
      resolveExistingId,
      links,
      managedWorkspaces,
      managedCatalogLoaded,
      sessionImportedIds,
    ],
  );

  const getActionState = useCallback(
    (cwd: string): LocalWorkspaceManagedActionState | undefined => {
      if (!enabled) return undefined;
      const normalized = normalizeLocalWorkspacePath(cwd);
      if (!normalized || !eligiblePaths.has(normalized)) return undefined;
      if (importingPaths.has(normalized)) return 'importing';
      const existingId = resolveExistingId(
        normalized,
        links,
        managedWorkspaces,
        managedCatalogLoaded,
        sessionImportedIds,
      );
      if (existingId) return 'open';
      if (!canImportLocalDir && !selectRegistrationNode(registrationNodes)) {
        return undefined;
      }
      return 'import';
    },
    [
      enabled,
      eligiblePaths,
      importingPaths,
      resolveExistingId,
      links,
      managedWorkspaces,
      managedCatalogLoaded,
      sessionImportedIds,
      canImportLocalDir,
      registrationNodes,
    ],
  );

  const getError = useCallback(
    (cwd: string): string | undefined =>
      errorsByPath[normalizeLocalWorkspacePath(cwd)],
    [errorsByPath],
  );

  const openOrImportWorkspace = useCallback(
    async (
      ws: DaemonWorkspaceCapability,
      options?: { navigate?: boolean },
    ): Promise<LocalWorkspaceManagedImportResult> => {
      const navigate = options?.navigate !== false;
      const normalized = normalizeLocalWorkspacePath(ws.cwd);
      const displayLabel =
        ws.displayName?.trim() || stableDisplayNameForLocalPath(ws.cwd);

      if (!binding || !isEligibleLocalWorkspace(ws) || !normalized) {
        return { status: 'failed', error: 'Workspace cannot be imported.' };
      }

      const existingId = resolveExistingId(
        normalized,
        linksRef.current,
        managedWorkspacesRef.current,
        catalogLoadedRef.current,
        sessionImportedIdsRef.current,
      );
      if (existingId) {
        if (navigate) {
          onSelectManagedWorkspace(existingId);
          if (onToast && translate) {
            onToast(
              translate('managedImport.toast.opened', { name: displayLabel }),
              'default',
            );
          }
        }
        return { status: 'reused', workspaceId: existingId };
      }

      if (inFlightRef.current.has(normalized)) {
        return { status: 'failed', error: 'Import already in progress.' };
      }

      inFlightRef.current.add(normalized);
      setImportingPaths((prev) => new Set(prev).add(normalized));
      setErrorsByPath((prev) => {
        if (!(normalized in prev)) return prev;
        const next = { ...prev };
        delete next[normalized];
        return next;
      });

      const stableName = stableDisplayNameForLocalPath(normalized);
      const abort = new AbortController();
      const lifecycle = lifecycleAbortRef.current;
      const onLifecycleAbort = () => abort.abort();
      if (lifecycle?.signal.aborted) abort.abort();
      else
        lifecycle?.signal.addEventListener('abort', onLifecycleAbort, {
          once: true,
        });

      function completeImport(
        importedWorkspace: ManagedAgentWorkspace,
      ): LocalWorkspaceManagedImportResult {
        const link: StoredManagedImportLink = {
          workspaceId: importedWorkspace.workspaceId,
          displayName: importedWorkspace.displayName || stableName,
          importedAt: new Date().toISOString(),
        };
        const updatedLinks = writeStoredManagedImportLink(
          storageKey,
          normalized,
          link,
        );
        linksRef.current = updatedLinks;
        setLinks(updatedLinks);
        const currentManaged = managedWorkspacesRef.current;
        const nextSessionIds = new Set<string>();
        if (sessionImportCatalogRef.current === currentManaged) {
          for (const id of sessionImportedIdsRef.current) {
            nextSessionIds.add(id);
          }
        }
        nextSessionIds.add(importedWorkspace.workspaceId);
        sessionImportCatalogRef.current = currentManaged;
        sessionImportedIdsRef.current = nextSessionIds;
        setSessionImportedIds(nextSessionIds);
        notifyManagedWorkspaceRefresh(storageKey);

        if (navigate) {
          onSelectManagedWorkspace(importedWorkspace.workspaceId);
          if (onToast && translate) {
            onToast(
              translate('managedImport.toast.imported', {
                name: displayLabel,
              }),
              'success',
            );
          }
        }
        return {
          status: 'imported',
          workspaceId: importedWorkspace.workspaceId,
        };
      }

      let promptHoldsSlot = false;
      const releaseSlot = () => {
        inFlightRef.current.delete(normalized);
        setImportingPaths((prev) => {
          const next = new Set(prev);
          next.delete(normalized);
          return next;
        });
      };
      try {
        let importedWorkspace: ManagedAgentWorkspace | undefined;
        const registrationNode = selectRegistrationNode(registrationNodes);

        if (binding.registration && registrationNode) {
          const checked = await binding.registration.checkDirectory(
            { nodeId: registrationNode.nodeId, path: normalized },
            { clientId, signal: abort.signal },
          );
          if (
            checked.nodeId !== registrationNode.nodeId ||
            !checked.canonicalPath
          ) {
            throw new Error('Workspace directory check failed.');
          }
          const canonical = checked.canonicalPath;
          const idempotencyKey = deterministicWorkspaceImportKey(
            canonical,
            'register',
            registrationNode.nodeId,
          );
          let operation = await binding.registration.create(
            {
              nodeId: registrationNode.nodeId,
              path: canonical,
              displayName: stableDisplayNameForLocalPath(canonical),
            },
            { clientId, idempotencyKey, signal: abort.signal },
          );
          for (
            let attempt = 0;
            attempt < REGISTRATION_POLL_MAX_ATTEMPTS &&
            (operation.status === 'pending' || operation.status === 'running');
            attempt += 1
          ) {
            await waitMs(REGISTRATION_POLL_INTERVAL_MS, abort.signal);
            operation = await binding.registration.query(
              operation.operationId,
              { clientId, signal: abort.signal },
            );
          }
          if (operation.status !== 'completed' || !operation.workspaceId) {
            throw new Error(
              operation.status === 'failed' || operation.status === 'cancelled'
                ? 'Managed workspace registration failed.'
                : 'Managed workspace registration did not settle.',
            );
          }
          importedWorkspace = await binding.get(operation.workspaceId, {
            clientId,
            signal: abort.signal,
          });
        } else if (canImportLocalDir && binding.createWorkspace) {
          const canPromptRestore = Boolean(
            navigate &&
              canRestoreList &&
              binding.listRemovedWorkspaces &&
              binding.restoreWorkspace,
          );
          const idempotencyKey = deterministicWorkspaceImportKey(
            normalized,
            'local',
          );
          const retryCreate = async () => {
            const retryAbort = new AbortController();
            const onRetryLifecycleAbort = () => retryAbort.abort();
            if (lifecycle?.signal.aborted) retryAbort.abort();
            else
              lifecycle?.signal.addEventListener(
                'abort',
                onRetryLifecycleAbort,
                { once: true },
              );
            inFlightRef.current.add(normalized);
            setImportingPaths((prev) => new Set(prev).add(normalized));
            try {
              const created = await binding.createWorkspace!(
                { displayName: stableName, localPath: normalized },
                { clientId, idempotencyKey, signal: retryAbort.signal },
              );
              if (!retryAbort.signal.aborted) completeImport(created);
            } catch (failure) {
              const message =
                failure instanceof Error ? failure.message : String(failure);
              if (!retryAbort.signal.aborted) {
                setErrorsByPath((prev) => ({ ...prev, [normalized]: message }));
                if (onToast && translate) {
                  onToast(
                    translate('managedImport.toast.failed', {
                      name: displayLabel,
                      error: message,
                    }),
                    'error',
                  );
                }
              }
            } finally {
              lifecycle?.signal.removeEventListener(
                'abort',
                onRetryLifecycleAbort,
              );
              inFlightRef.current.delete(normalized);
              setImportingPaths((prev) => {
                const next = new Set(prev);
                next.delete(normalized);
                return next;
              });
            }
          };
          const startRestorePrompt = (
            options: Pick<
              LocalWorkspaceRestorePrompt,
              'match' | 'storageRemoved' | 'preferredWorkspaceId'
            >,
            retryAfterRestore: boolean,
          ) => {
            promptHoldsSlot = true;
            setRestorePrompt({
              ...options,
              id: `rp-${++promptSeq.current}`,
              binding: {
                listRemovedWorkspaces: binding.listRemovedWorkspaces!,
                restoreWorkspace: binding.restoreWorkspace!,
              },
              onRestored: (restored) => {
                setRestorePrompt(undefined);
                if (abort.signal.aborted) {
                  releaseSlot();
                  return;
                }
                if (retryAfterRestore) {
                  void retryCreate();
                } else {
                  completeImport(restored);
                  releaseSlot();
                }
              },
              onClose: () => {
                releaseSlot();
                setRestorePrompt(undefined);
              },
            });
          };
          if (canPromptRestore) {
            let removed: Array<{ workspaceId: string; displayName: string }> =
              [];
            try {
              removed = (
                await binding.listRemovedWorkspaces!(
                  { localPath: normalized },
                  { clientId, signal: abort.signal },
                )
              ).data;
            } catch {
              if (abort.signal.aborted) {
                return { status: 'failed', error: 'Import aborted.' };
              }
            }
            if (removed.length > 0) {
              startRestorePrompt(
                { match: { localPath: normalized, data: removed } },
                false,
              );
              return { status: 'restore-pending' };
            }
          }
          try {
            importedWorkspace = await binding.createWorkspace(
              {
                displayName: stableName,
                localPath: normalized,
              },
              { clientId, idempotencyKey, signal: abort.signal },
            );
          } catch (failure) {
            if (
              canPromptRestore &&
              !abort.signal.aborted &&
              typeof failure === 'object' &&
              failure !== null &&
              (failure as { code?: unknown }).code ===
                'workspace_storage_removed'
            ) {
              const rawId = (failure as { removedWorkspaceId?: unknown })
                .removedWorkspaceId;
              startRestorePrompt(
                {
                  storageRemoved: true,
                  preferredWorkspaceId:
                    typeof rawId === 'string' ? rawId : undefined,
                },
                true,
              );
              return { status: 'restore-pending' };
            }
            throw failure;
          }
        } else {
          throw new Error(
            'Managed workspace directory import is not enabled on this gateway.',
          );
        }

        if (abort.signal.aborted) {
          return { status: 'failed', error: 'Import aborted.' };
        }
        return completeImport(importedWorkspace);
      } catch (failure) {
        const message =
          failure instanceof Error ? failure.message : String(failure);
        if (!abort.signal.aborted) {
          setErrorsByPath((prev) => ({ ...prev, [normalized]: message }));
        }
        if (navigate && onToast && translate && !abort.signal.aborted) {
          onToast(
            translate('managedImport.toast.failed', {
              name: displayLabel,
              error: message,
            }),
            'error',
          );
        }
        return { status: 'failed', error: message };
      } finally {
        lifecycle?.signal.removeEventListener('abort', onLifecycleAbort);
        if (!promptHoldsSlot) {
          releaseSlot();
        }
      }
    },
    [
      binding,
      registrationNodes,
      canImportLocalDir,
      canRestoreList,
      clientId,
      storageKey,
      resolveExistingId,
      onSelectManagedWorkspace,
      onToast,
      translate,
    ],
  );

  const importWorkspaces = useCallback(
    async (targets: readonly DaemonWorkspaceCapability[]) => {
      let imported = 0;
      let reused = 0;
      let failed = 0;
      for (const ws of targets) {
        const result = await openOrImportWorkspace(ws, { navigate: false });
        if (result.status === 'imported') imported += 1;
        else if (result.status === 'reused') reused += 1;
        else failed += 1;
      }
      if (onToast && translate) {
        onToast(
          translate('managedImport.toast.batchComplete', {
            imported,
            reused,
            failed,
          }),
          failed > 0 ? 'error' : 'success',
        );
      }
      return { imported, reused, failed };
    },
    [openOrImportWorkspace, onToast, translate],
  );

  return {
    enabled,
    clientId,
    importableWorkspaces,
    restorePrompt,
    getActionState,
    getImportedWorkspaceId,
    getError,
    openOrImportWorkspace,
    importWorkspaces,
  };
}
