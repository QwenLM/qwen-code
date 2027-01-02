/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Badge } from '../../ui/badge';
import { Button } from '../../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../ui/dialog';
import { Input } from '../../ui/input';
import { Label } from '../../ui/label';
import type {
  ManagedAgentProvider,
  ManagedAgentWorkspace,
} from '../managed-agent-provider';
import { readPersonalWorkspace } from './personal-worker-binding';
import {
  formatPersonalWorkerNodeStateLabel,
  resolvePersonalWorkerNodeState,
} from './personal-worker-workspace-meta';
import { WorkerRegistrationSteps } from './WorkerRegistrationSteps';
import {
  formatWorkerGatewayError,
  useComputeNodesMessages,
} from './compute-nodes-messages';
import {
  resolveEffectiveNodeWorkspaceMode,
  type DirectoryProbeResult,
  type PersonalWorkspaceRecord,
  type WorkerGatewayClient,
  type WorkerGatewayNode,
  type WorkspaceIsolationClass,
} from './worker-gateway-client';
import { directoryProbeReason } from './PersonalWorkerDirectoryBrowser';
import { WorkerDirectorySpace } from './PersonalWorkerResources';
import { useWorkerWorkspaceMessages } from './worker-workspace-messages';

export function isUsableFocusTarget(
  el: HTMLElement | null | undefined,
): el is HTMLElement {
  if (
    !el ||
    !el.isConnected ||
    el.hasAttribute('disabled') ||
    el.getAttribute('aria-disabled') === 'true' ||
    el.closest('[hidden], [inert], [aria-hidden="true"]')
  ) {
    return false;
  }
  if (typeof window !== 'undefined' && window.getComputedStyle) {
    const style = window.getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none') {
      return false;
    }
  }
  return true;
}

function firstUsableFromSelector(selector: string): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  for (const el of document.querySelectorAll<HTMLElement>(selector)) {
    if (isUsableFocusTarget(el)) return el;
  }
  return null;
}

export interface WorkerWorkspaceBindDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly node: WorkerGatewayNode | null;
  readonly catalogNodes?: readonly WorkerGatewayNode[];
  readonly fromWizard?: boolean;
  readonly externalShellEnabled?: boolean | null;
  readonly client: WorkerGatewayClient;
  readonly managedBinding?: {
    binding: NonNullable<ManagedAgentProvider['workspaceBinding']>;
    clientId: string;
  };
  readonly onWorkspaceCreated?: (
    workspace: PersonalWorkspaceRecord,
    verified?: ManagedAgentWorkspace,
  ) => void;
  readonly returnFocusRef?: React.RefObject<HTMLElement | null>;
}

export const WorkerWorkspaceBindDialog = React.forwardRef<
  HTMLDivElement,
  WorkerWorkspaceBindDialogProps
>(function WorkerWorkspaceBindDialog(
  {
    open,
    onOpenChange,
    node,
    catalogNodes,
    client,
    managedBinding,
    onWorkspaceCreated,
    fromWizard,
    externalShellEnabled,
    returnFocusRef,
  },
  ref,
) {
  const copy = useComputeNodesMessages();
  const workerCopy = useWorkerWorkspaceMessages();
  const [targetPath, setTargetPath] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [isolationClass, setIsolationClass] =
    useState<WorkspaceIsolationClass>('session');
  const [probeBusy, setProbeBusy] = useState(false);
  const [probeFailed, setProbeFailed] = useState(false);
  const [probeState, setProbeState] = useState<{
    readonly nodeId: string;
    readonly path: string;
    readonly result: DirectoryProbeResult;
    readonly sampledAt: number;
  } | null>(null);
  const [createBusy, setCreateBusy] = useState(false);
  const [createdWorkspace, setCreatedWorkspace] =
    useState<PersonalWorkspaceRecord | null>(null);
  const [error, setError] = useState<string | null>(null);

  const nodeId = node?.nodeId;
  const currentNode = catalogNodes
    ? catalogNodes.find((item) => item.nodeId === nodeId)
    : node;
  const nodeState = currentNode
    ? resolvePersonalWorkerNodeState(currentNode)
    : 'UNKNOWN';
  const available = nodeState === 'ONLINE';
  const [loadedShellEnabled, setLoadedShellEnabled] = useState<boolean | null>(
    null,
  );
  const needsPolicy =
    open &&
    externalShellEnabled === undefined &&
    node?.capabilities.includes('fg-shell/1');
  useEffect(() => {
    if (!needsPolicy) return;
    let active = true;
    setLoadedShellEnabled(null);
    void client.getOpsPolicy?.().then(
      (policy) => {
        if (active) setLoadedShellEnabled(policy?.externalShellEnabled ?? null);
      },
      (error) =>
        console.warn('Failed to load worker gateway ops policy', error),
    );
    return () => {
      active = false;
    };
  }, [client, needsPolicy]);

  const defaultRoot = node?.allowedRoots[0] ?? '';
  const cleanTargetPath = targetPath.trim();
  const currentPathRef = useRef(cleanTargetPath);
  currentPathRef.current = cleanTargetPath;
  const currentNodeIdRef = useRef(nodeId);
  currentNodeIdRef.current = nodeId;
  const probeSeqRef = useRef(0);
  const probeAbortRef = useRef<AbortController | null>(null);
  const createAbortRef = useRef<AbortController | null>(null);

  const cancelInFlightProbe = useCallback(() => {
    probeSeqRef.current += 1;
    probeAbortRef.current?.abort();
    probeAbortRef.current = null;
    setProbeBusy(false);
    setProbeState(null);
    setProbeFailed(false);
  }, []);

  useEffect(() => {
    if (!available) cancelInFlightProbe();
  }, [available, cancelInFlightProbe]);

  useEffect(() => {
    probeSeqRef.current += 1;
    probeAbortRef.current?.abort();
    probeAbortRef.current = null;
    createAbortRef.current?.abort();
    createAbortRef.current = null;
    setCreateBusy(false);
    setProbeBusy(false);
    setProbeState(null);
    setProbeFailed(false);
    if (!open || !nodeId) return;
    setTargetPath(defaultRoot);
    setDisplayName('');
    setIsolationClass('session');
    setCreatedWorkspace(null);
    setError(null);
  }, [open, nodeId, defaultRoot]);

  useEffect(
    () => () => {
      probeSeqRef.current += 1;
      probeAbortRef.current?.abort();
      createAbortRef.current?.abort();
    },
    [],
  );

  const handlePathChange = (nextPath: string) => {
    if (nextPath.trim() === cleanTargetPath) {
      setTargetPath(nextPath);
      return;
    }
    setTargetPath(nextPath);
    setError(null);
    setCreatedWorkspace(null);
    cancelInFlightProbe();
  };

  const handleProbe = async () => {
    if (!node || !available || !cleanTargetPath) return;
    const requestNodeId = node.nodeId;
    const requestPath = cleanTargetPath;
    const seq = (probeSeqRef.current += 1);
    probeAbortRef.current?.abort();
    const controller = new AbortController();
    probeAbortRef.current = controller;
    setProbeBusy(true);
    setProbeFailed(false);
    setError(null);
    setProbeState(null);
    try {
      const result = await client.probeDirectory(
        requestNodeId,
        requestPath,
        controller.signal,
      );
      if (
        controller.signal.aborted ||
        seq !== probeSeqRef.current ||
        currentPathRef.current !== requestPath
      ) {
        return;
      }
      setProbeState({
        nodeId: requestNodeId,
        path: requestPath,
        result,
        sampledAt: Date.now(),
      });
    } catch (failure) {
      if (
        controller.signal.aborted ||
        seq !== probeSeqRef.current ||
        currentPathRef.current !== requestPath
      ) {
        return;
      }
      setProbeFailed(true);
      setError(formatWorkerGatewayError(failure, copy));
    } finally {
      if (seq === probeSeqRef.current) {
        setProbeBusy(false);
        if (probeAbortRef.current === controller) {
          probeAbortRef.current = null;
        }
      }
    }
  };

  const activeProbe =
    probeState !== null &&
    probeState.nodeId === nodeId &&
    probeState.path === cleanTargetPath
      ? probeState.result
      : null;

  const handleCreate = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (
      !node ||
      !available ||
      !cleanTargetPath ||
      createBusy ||
      probeBlocked ||
      (fromWizard && (!probeAllowed || createdWorkspace))
    )
      return;
    const requestNodeId = node.nodeId;
    const inputPathAtSubmit = cleanTargetPath;
    const requestPath = activeProbe?.canonicalPath?.trim() ?? inputPathAtSubmit;
    setCreateBusy(true);
    setError(null);
    createAbortRef.current?.abort();
    const controller = new AbortController();
    createAbortRef.current = controller;
    const timeoutId = window.setTimeout(() => {
      if (controller.signal.aborted) return;
      controller.abort();
      createAbortRef.current = null;
      setCreateBusy(false);
      setError(workerCopy.bindingTimeout);
    }, 30_000);
    try {
      const workspace = await client.createWorkspace(
        {
          nodeId: requestNodeId,
          path: requestPath,
          ...(displayName.trim() ? { displayName: displayName.trim() } : {}),
          isolationClass,
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      if (workspace.isolationClass !== isolationClass) {
        setError(
          copy.existingWorkspaceDifferentIsolation(
            workspace.isolationClass === 'workspace'
              ? copy.workspaceIsolationWorkspace
              : copy.workspaceIsolationSession,
          ),
        );
        return;
      }
      const verified =
        managedBinding &&
        (await readPersonalWorkspace(
          managedBinding.binding,
          workspace.workspaceId,
          managedBinding.clientId,
          controller.signal,
          copy,
        ));
      if (controller.signal.aborted) return;
      if (
        currentNodeIdRef.current === requestNodeId &&
        currentPathRef.current === inputPathAtSubmit
      ) {
        setIsolationClass(workspace.isolationClass);
        setCreatedWorkspace(workspace);
        if (verified) onWorkspaceCreated?.(workspace, verified);
        else onWorkspaceCreated?.(workspace);
      }
    } catch (failure) {
      if (
        !controller.signal.aborted &&
        currentNodeIdRef.current === requestNodeId &&
        currentPathRef.current === inputPathAtSubmit
      ) {
        setError(formatWorkerGatewayError(failure, copy));
      }
    } finally {
      window.clearTimeout(timeoutId);
      if (createAbortRef.current === controller) {
        setCreateBusy(false);
        createAbortRef.current = null;
      }
    }
  };

  const probeBlockedReason = activeProbe
    ? directoryProbeReason(activeProbe)
    : undefined;
  const probeAllowed = activeProbe !== null && probeBlockedReason === undefined;
  const probeBlocked =
    probeBusy || probeFailed || probeBlockedReason !== undefined;

  const summaryPath =
    probeAllowed && activeProbe?.canonicalPath
      ? activeProbe.canonicalPath.trim()
      : cleanTargetPath;
  const canCreate =
    !createBusy &&
    available &&
    Boolean(cleanTargetPath) &&
    cleanTargetPath.length <= 1024 &&
    !probeBlocked &&
    !createdWorkspace &&
    (!fromWizard || probeAllowed);

  const probeReason = probeBlockedReason ?? 'local_policy_denied';

  const handleOpenChange = (next: boolean) => {
    if (!next && createBusy) return;
    onOpenChange(next);
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        ref={ref}
        data-testid="worker-workspace-bind-dialog"
        className="flex flex-col overflow-hidden sm:max-w-lg"
        onCloseAutoFocus={(event) => {
          if (!returnFocusRef) return;
          const preferred = returnFocusRef.current;
          let chosen: HTMLElement | null = isUsableFocusTarget(preferred)
            ? preferred
            : null;
          if (!chosen && preferred?.parentElement) {
            for (const btn of preferred.parentElement.querySelectorAll<HTMLElement>(
              'button',
            )) {
              if (isUsableFocusTarget(btn)) {
                chosen = btn;
                break;
              }
            }
          }
          if (!chosen) {
            chosen = firstUsableFromSelector(
              'button[data-add-workspace-trigger="true"], button[aria-label="Add workspace"], button[title="Add workspace"]',
            );
          }
          if (!chosen) {
            chosen = firstUsableFromSelector(
              'main button:not([disabled]), main textarea:not([disabled]), [role="main"] button:not([disabled]), textarea:not([disabled])',
            );
          }
          if (chosen) {
            event.preventDefault();
            chosen.focus();
          }
        }}
      >
        <form
          className="flex min-h-0 min-w-0 flex-1 flex-col"
          onSubmit={(event) => void handleCreate(event)}
        >
          <div className="min-h-0 flex-1 overflow-y-auto pe-1">
            <DialogHeader>
              <DialogTitle className="break-all pe-6">
                {copy.workspaceBindTitle(
                  node?.displayName ?? node?.nodeId ?? '',
                )}
                {!available && (
                  <span role="status" className="whitespace-nowrap">
                    {workerCopy.badgeStatusSuffix(
                      formatPersonalWorkerNodeStateLabel(nodeState, workerCopy),
                    )}
                  </span>
                )}
              </DialogTitle>
              <DialogDescription>
                {copy.workspaceBindDescription}
              </DialogDescription>
            </DialogHeader>

            <fieldset disabled={createBusy} className="my-3 min-w-0 space-y-3">
              {fromWizard && <WorkerRegistrationSteps step={3} />}
              {node &&
                (() => {
                  const effectiveMode = resolveEffectiveNodeWorkspaceMode(
                    node.capabilities,
                    externalShellEnabled === undefined
                      ? loadedShellEnabled
                      : externalShellEnabled,
                    isolationClass,
                  );
                  if (effectiveMode === 'unknown') {
                    return null;
                  }
                  const isShellEnabled = effectiveMode === 'files-and-shell';
                  const modeLabel = isShellEnabled
                    ? copy.effectiveModeFilesAndShell
                    : copy.effectiveModeFilesOnly;
                  const modeHint =
                    effectiveMode === 'files-and-shell'
                      ? copy.effectiveModeFilesAndShellHint
                      : effectiveMode === 'files-only-workspace-isolation'
                        ? copy.effectiveModeWorkspaceIsolationHint
                        : effectiveMode === 'files-only-server-disabled'
                          ? copy.effectiveModeServerDisabledHint
                          : copy.effectiveModeNodeDisabledHint;
                  return (
                    <div
                      data-testid="bind-workspace-execution-mode"
                      data-bind-workspace-execution-mode={effectiveMode}
                      className="space-y-1 rounded-md border border-border bg-muted/40 px-2.5 py-2 text-xs"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge
                          variant={isShellEnabled ? 'secondary' : 'outline'}
                        >
                          {modeLabel}
                        </Badge>
                      </div>
                      <p className="text-muted-foreground [overflow-wrap:anywhere]">
                        {modeHint}
                      </p>
                    </div>
                  );
                })()}
              <div className="space-y-2">
                <Label htmlFor="worker-workspace-path">
                  {copy.workspacePathLabel}
                </Label>
                <div className="flex flex-col gap-1.5 sm:flex-row">
                  <Input
                    id="worker-workspace-path"
                    required
                    aria-describedby="worker-workspace-path-hint"
                    value={targetPath}
                    onChange={(event) => handlePathChange(event.target.value)}
                    placeholder={copy.workspacePathPlaceholder}
                    className="min-w-0 flex-1 font-mono text-xs"
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="worker-directory-probe"
                    disabled={
                      probeBusy ||
                      !available ||
                      !targetPath.trim() ||
                      cleanTargetPath.length > 1024
                    }
                    onClick={() => void handleProbe()}
                  >
                    {probeBusy ? copy.workspaceProbing : copy.workspaceProbe}
                  </Button>
                </div>
                <p
                  id="worker-workspace-path-hint"
                  className="text-xs text-muted-foreground"
                >
                  {copy.workspacePathHint}
                </p>
                {cleanTargetPath.length > 1024 && (
                  <p role="alert" className="text-xs text-destructive">
                    {copy.workspaceProbeBlocked('path_exceeds_1024_characters')}
                  </p>
                )}
                {node && node.allowedRoots.length > 0 && (
                  <div className="space-y-1 pt-0.5">
                    <p className="text-xs text-muted-foreground">
                      {copy.workspaceAllowedRootsHint}
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                      {node.allowedRoots.map((root) => (
                        <Button
                          key={root}
                          type="button"
                          size="sm"
                          variant={
                            cleanTargetPath === root ? 'secondary' : 'outline'
                          }
                          aria-pressed={cleanTargetPath === root}
                          className="h-6 max-w-full px-2 font-mono text-xs"
                          onClick={() => handlePathChange(root)}
                        >
                          <span className="truncate">{root}</span>
                        </Button>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {activeProbe && (
                <div
                  role="status"
                  data-testid="directory-probe-result"
                  className={
                    probeAllowed
                      ? 'rounded border border-border bg-muted/40 px-2.5 py-2 text-xs text-foreground [overflow-wrap:anywhere]'
                      : 'rounded border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-xs text-destructive [overflow-wrap:anywhere]'
                  }
                >
                  {probeAllowed
                    ? copy.workspaceProbeAllowed(activeProbe.canonicalPath)
                    : copy.workspaceProbeBlocked(probeReason)}
                  {node && probeAllowed && probeState && (
                    <WorkerDirectorySpace
                      node={node}
                      measurement={
                        activeProbe.diskFreeBytes === undefined
                          ? undefined
                          : {
                              bytes: activeProbe.diskFreeBytes,
                              sampledAt: probeState.sampledAt,
                            }
                      }
                    />
                  )}
                </div>
              )}

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="worker-workspace-name">
                    {copy.workspaceDisplayNameLabel}
                  </Label>
                  <Input
                    id="worker-workspace-name"
                    value={displayName}
                    onChange={(event) => setDisplayName(event.target.value)}
                    placeholder={copy.workspaceDisplayNamePlaceholder}
                  />
                </div>

                <div className="space-y-1">
                  <span className="block text-xs font-medium text-foreground">
                    {copy.workspaceIsolationLabel}
                  </span>
                  <div
                    role="group"
                    aria-label={copy.workspaceIsolationLabel}
                    aria-describedby="worker-workspace-isolation-hint"
                    className="flex flex-wrap gap-1.5 pt-0.5"
                  >
                    {(['session', 'workspace'] as const).map((option) => (
                      <Button
                        key={option}
                        type="button"
                        size="sm"
                        variant={
                          isolationClass === option ? 'default' : 'outline'
                        }
                        data-isolation={option}
                        aria-pressed={isolationClass === option}
                        disabled={createBusy}
                        onClick={() => {
                          if (isolationClass !== option) {
                            setCreatedWorkspace(null);
                            setIsolationClass(option);
                          }
                          if (!probeFailed) setError(null);
                        }}
                      >
                        {option === 'session'
                          ? copy.workspaceIsolationSession
                          : copy.workspaceIsolationWorkspace}
                      </Button>
                    ))}
                  </div>
                  <p
                    id="worker-workspace-isolation-hint"
                    data-testid="workspace-isolation-hint"
                    className="text-xs text-muted-foreground"
                  >
                    {isolationClass === 'session'
                      ? copy.workspaceIsolationSessionHint
                      : copy.workspaceIsolationWorkspaceHint}
                  </p>
                </div>
              </div>

              {error && (
                <p
                  role="alert"
                  className="rounded border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
                >
                  {error}
                </p>
              )}

              {createdWorkspace && (
                <div
                  role="status"
                  data-testid="workspace-created-result"
                  className="flex flex-wrap items-center gap-1.5 rounded border border-border bg-muted/40 px-2.5 py-2 text-xs text-foreground"
                >
                  <Badge variant="default">
                    {createdWorkspace.isolationClass}
                  </Badge>
                  <span className="break-all">
                    {copy.workspaceCreatedFeedback(
                      createdWorkspace.workspaceId,
                      createdWorkspace.virtualMountRoot,
                    )}
                  </span>
                </div>
              )}
            </fieldset>
          </div>

          {summaryPath && canCreate && (
            <div className="shrink-0 pb-3">
              <p
                className="max-h-16 overflow-y-auto text-xs text-muted-foreground [overflow-wrap:anywhere]"
                data-testid="workspace-create-summary"
              >
                {copy.workspaceCreateSummary(
                  node?.displayName ?? node?.nodeId ?? '',
                  summaryPath,
                  isolationClass === 'session'
                    ? copy.workspaceIsolationSession
                    : copy.workspaceIsolationWorkspace,
                )}
              </p>
            </div>
          )}
          <DialogFooter className="shrink-0">
            <Button
              type="button"
              variant="outline"
              data-testid="worker-bind-close"
              disabled={createBusy}
              onClick={() => handleOpenChange(false)}
            >
              {copy.close}
            </Button>
            <Button type="submit" disabled={!canCreate}>
              {createBusy ? copy.workspaceCreating : copy.workspaceCreate}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
});
