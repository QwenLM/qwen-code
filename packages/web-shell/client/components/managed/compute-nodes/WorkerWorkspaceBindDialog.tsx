/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as React from 'react';
import { useEffect, useState } from 'react';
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
import {
  formatWorkerGatewayError,
  useComputeNodesMessages,
} from './compute-nodes-messages';
import type {
  DirectoryProbeResult,
  PersonalWorkspaceRecord,
  WorkerGatewayClient,
  WorkerGatewayNode,
  WorkspaceIsolationClass,
} from './worker-gateway-client';

export interface WorkerWorkspaceBindDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly node: WorkerGatewayNode | null;
  readonly client: WorkerGatewayClient;
  readonly onWorkspaceCreated?: (workspace: PersonalWorkspaceRecord) => void;
}

export const WorkerWorkspaceBindDialog = React.forwardRef<
  HTMLDivElement,
  WorkerWorkspaceBindDialogProps
>(function WorkerWorkspaceBindDialog(
  { open, onOpenChange, node, client, onWorkspaceCreated },
  ref,
) {
  const copy = useComputeNodesMessages();
  const [targetPath, setTargetPath] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [isolationClass, setIsolationClass] =
    useState<WorkspaceIsolationClass>('session');
  const [probeBusy, setProbeBusy] = useState(false);
  const [probeResult, setProbeResult] = useState<DirectoryProbeResult | null>(
    null,
  );
  const [createBusy, setCreateBusy] = useState(false);
  const [createdWorkspace, setCreatedWorkspace] =
    useState<PersonalWorkspaceRecord | null>(null);
  const [error, setError] = useState<string | null>(null);

  const nodeId = node?.nodeId;
  const defaultRoot = node?.allowedRoots[0] ?? '';

  useEffect(() => {
    if (!open || !nodeId) return;
    setTargetPath(defaultRoot);
    setDisplayName('');
    setIsolationClass('session');
    setProbeResult(null);
    setCreatedWorkspace(null);
    setError(null);
  }, [open, nodeId, defaultRoot]);

  const handleProbe = async () => {
    if (!node || !targetPath.trim()) return;
    setProbeBusy(true);
    setError(null);
    setProbeResult(null);
    try {
      const result = await client.probeDirectory(
        node.nodeId,
        targetPath.trim(),
      );
      setProbeResult(result);
    } catch (failure) {
      setError(formatWorkerGatewayError(failure, copy));
    } finally {
      setProbeBusy(false);
    }
  };

  const handleCreate = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!node || !targetPath.trim()) return;
    setCreateBusy(true);
    setError(null);
    try {
      const workspace = await client.createWorkspace({
        nodeId: node.nodeId,
        path: probeResult?.canonicalPath || targetPath.trim(),
        ...(displayName.trim() ? { displayName: displayName.trim() } : {}),
        isolationClass,
      });
      setCreatedWorkspace(workspace);
      onWorkspaceCreated?.(workspace);
    } catch (failure) {
      setError(formatWorkerGatewayError(failure, copy));
    } finally {
      setCreateBusy(false);
    }
  };

  const probeAllowed =
    probeResult !== null &&
    probeResult.exists &&
    probeResult.isDirectory &&
    probeResult.allowed;

  const probeReason =
    probeResult?.reason ||
    (probeResult && !probeResult.exists
      ? 'not_found'
      : probeResult && !probeResult.isDirectory
        ? 'not_a_directory'
        : 'local_policy_denied');

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        ref={ref}
        data-testid="worker-workspace-bind-dialog"
        className="sm:max-w-lg"
      >
        <form onSubmit={(event) => void handleCreate(event)}>
          <DialogHeader>
            <DialogTitle>
              {copy.workspaceBindTitle(node?.displayName ?? node?.nodeId ?? '')}
            </DialogTitle>
            <DialogDescription>
              {copy.workspaceBindDescription}
            </DialogDescription>
          </DialogHeader>

          <div className="my-3 space-y-3">
            {node && node.allowedRoots.length > 0 && (
              <div className="space-y-1">
                <p className="text-xs text-muted-foreground">
                  {copy.workspaceAllowedRootsHint}
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {node.allowedRoots.map((root) => (
                    <Button
                      key={root}
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-6 max-w-full px-2 font-mono text-xs"
                      onClick={() => {
                        setTargetPath(root);
                        setProbeResult(null);
                      }}
                    >
                      <span className="truncate">{root}</span>
                    </Button>
                  ))}
                </div>
              </div>
            )}

            <div className="space-y-1">
              <Label htmlFor="worker-workspace-path">
                {copy.workspacePathLabel}
              </Label>
              <div className="flex flex-col gap-1.5 sm:flex-row">
                <Input
                  id="worker-workspace-path"
                  required
                  value={targetPath}
                  onChange={(event) => {
                    setTargetPath(event.target.value);
                    setProbeResult(null);
                  }}
                  placeholder={copy.workspacePathPlaceholder}
                  className="min-w-0 flex-1 font-mono text-xs"
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={probeBusy || !node || !targetPath.trim()}
                  onClick={() => void handleProbe()}
                >
                  {probeBusy ? copy.workspaceProbing : copy.workspaceProbe}
                </Button>
              </div>
            </div>

            {probeResult && (
              <div
                role="status"
                data-testid="directory-probe-result"
                className={
                  probeAllowed
                    ? 'rounded border border-border bg-muted/40 px-2.5 py-2 text-xs text-foreground'
                    : 'rounded border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-xs text-destructive'
                }
              >
                {probeAllowed
                  ? copy.workspaceProbeAllowed(probeResult.canonicalPath)
                  : copy.workspaceProbeBlocked(probeReason)}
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
                      aria-pressed={isolationClass === option}
                      onClick={() => setIsolationClass(option)}
                    >
                      {option === 'session'
                        ? copy.workspaceIsolationSession
                        : copy.workspaceIsolationWorkspace}
                    </Button>
                  ))}
                </div>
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
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={createBusy}
              onClick={() => onOpenChange(false)}
            >
              {copy.close}
            </Button>
            <Button
              type="submit"
              disabled={createBusy || !node || !targetPath.trim()}
            >
              {createBusy ? copy.workspaceCreating : copy.workspaceCreate}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
});
