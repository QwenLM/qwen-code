/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as React from 'react';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import { Separator } from '../ui/separator';
import type {
  PersonalWorkerClient,
  PersonalWorkerDirectoryProbeView,
  PersonalWorkerEnrollmentTokenView,
  PersonalWorkerNodeView,
  PersonalWorkerRegisteredWorkspaceView,
} from './personal-worker-client';

export interface PersonalWorkersDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  client: PersonalWorkerClient;
  serverOrigin?: string;
  onWorkspaceRegistered?: (
    workspace: PersonalWorkerRegisteredWorkspaceView,
  ) => void;
}

interface ScopedDirectoryProbe {
  readonly nodeId: string;
  readonly path: string;
  readonly result: PersonalWorkerDirectoryProbeView;
}

export function PersonalWorkersDialog({
  open,
  onOpenChange,
  client,
  serverOrigin,
  onWorkspaceRegistered,
}: PersonalWorkersDialogProps) {
  const [nodes, setNodes] = React.useState<PersonalWorkerNodeView[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);

  const [pairingCode, setPairingCode] = React.useState('');
  const [pairingName, setPairingName] = React.useState('');
  const [busyAction, setBusyAction] = React.useState<string | null>(null);

  const [tokenLabel, setTokenLabel] = React.useState('');
  const [issuedToken, setIssuedToken] =
    React.useState<PersonalWorkerEnrollmentTokenView | null>(null);

  const [selectedNodeId, setSelectedNodeId] = React.useState('');
  const [directoryPath, setDirectoryPath] = React.useState('');
  const [workspaceName, setWorkspaceName] = React.useState('');
  const [probe, setProbe] = React.useState<ScopedDirectoryProbe | null>(null);

  const mountedRef = React.useRef(true);
  const listAbortRef = React.useRef<AbortController | null>(null);
  const listSeqRef = React.useRef(0);
  const probeAbortRef = React.useRef<AbortController | null>(null);
  const probeSeqRef = React.useRef(0);
  const selectedNodeIdRef = React.useRef(selectedNodeId);
  selectedNodeIdRef.current = selectedNodeId;
  const directoryPathRef = React.useRef(directoryPath);
  directoryPathRef.current = directoryPath;

  const cancelInFlightProbe = React.useCallback(() => {
    probeSeqRef.current += 1;
    probeAbortRef.current?.abort();
    probeAbortRef.current = null;
    setBusyAction((current) => (current === 'probe' ? null : current));
  }, []);

  const resetDialogState = React.useCallback(() => {
    listSeqRef.current += 1;
    listAbortRef.current?.abort();
    listAbortRef.current = null;
    cancelInFlightProbe();
    setNodes([]);
    setLoading(false);
    setError(null);
    setNotice(null);
    setPairingCode('');
    setPairingName('');
    setBusyAction(null);
    setTokenLabel('');
    setIssuedToken(null);
    setSelectedNodeId('');
    setDirectoryPath('');
    setWorkspaceName('');
    setProbe(null);
  }, [cancelInFlightProbe]);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      listAbortRef.current?.abort();
      probeAbortRef.current?.abort();
    };
  }, []);

  const refreshNodes = React.useCallback(async () => {
    listAbortRef.current?.abort();
    const controller = new AbortController();
    listAbortRef.current = controller;
    const seq = ++listSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const response = await client.listNodes(false, controller.signal);
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        listSeqRef.current !== seq
      ) {
        return;
      }
      setNodes(response.nodes);
      setSelectedNodeId((current) => {
        if (current && response.nodes.some((n) => n.nodeId === current)) {
          return current;
        }
        const firstActive = response.nodes.find((n) => n.state === 'ACTIVE');
        return firstActive ? firstActive.nodeId : '';
      });
    } catch (err) {
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        listSeqRef.current !== seq
      ) {
        return;
      }
      setError(
        err instanceof Error ? err.message : 'Failed to load personal workers.',
      );
    } finally {
      if (mountedRef.current && listSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, [client]);

  React.useEffect(() => {
    if (!open) {
      resetDialogState();
      return;
    }
    resetDialogState();
    void refreshNodes();
  }, [open, client, refreshNodes, resetDialogState]);

  const handleApprovePairing = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = pairingCode.trim();
    if (!trimmed || busyAction !== null) return;
    setBusyAction('approve');
    setError(null);
    setNotice(null);
    try {
      const approved = await client.approvePairing(
        trimmed,
        pairingName.trim() || undefined,
      );
      if (!mountedRef.current) return;
      setPairingCode('');
      setPairingName('');
      setNotice(
        `Approved device "${approved.displayName}". Waiting for CLI to finish enrollment.`,
      );
      await refreshNodes();
    } catch (err) {
      if (!mountedRef.current) return;
      setError(
        err instanceof Error ? err.message : 'Failed to approve pairing code.',
      );
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  };

  const handleGenerateToken = async () => {
    if (busyAction !== null) return;
    setBusyAction('token');
    setError(null);
    setNotice(null);
    try {
      const result = await client.createEnrollmentToken(
        tokenLabel.trim() || undefined,
      );
      if (!mountedRef.current) return;
      setIssuedToken(result);
      setTokenLabel('');
    } catch (err) {
      if (!mountedRef.current) return;
      setError(
        err instanceof Error
          ? err.message
          : 'Failed to generate enrollment token.',
      );
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  };

  const handleRevoke = async (nodeId: string) => {
    if (busyAction !== null) return;
    setBusyAction(`revoke:${nodeId}`);
    setError(null);
    setNotice(null);
    try {
      await client.revokeNode(nodeId);
      if (!mountedRef.current) return;
      setNotice(`Revoked device ${nodeId}.`);
      await refreshNodes();
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : 'Failed to revoke device.');
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  };

  const handleCheckDirectory = async () => {
    const targetNodeId = selectedNodeId;
    const targetPath = directoryPath.trim();
    if (!targetNodeId || !targetPath) return;
    cancelInFlightProbe();
    const controller = new AbortController();
    probeAbortRef.current = controller;
    const seq = probeSeqRef.current;
    setBusyAction('probe');
    setError(null);
    setProbe(null);
    try {
      const result = await client.checkDirectory(
        targetNodeId,
        targetPath,
        controller.signal,
      );
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        probeSeqRef.current !== seq ||
        selectedNodeIdRef.current !== targetNodeId ||
        directoryPathRef.current.trim() !== targetPath
      ) {
        return;
      }
      setProbe({ nodeId: targetNodeId, path: targetPath, result });
    } catch (err) {
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        probeSeqRef.current !== seq
      ) {
        return;
      }
      setError(
        err instanceof Error ? err.message : 'Failed to check directory.',
      );
    } finally {
      if (mountedRef.current && probeSeqRef.current === seq) {
        setBusyAction(null);
      }
    }
  };

  const handleRegisterWorkspace = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmedPath = directoryPath.trim();
    if (!selectedNodeId || !trimmedPath || busyAction !== null) return;
    setBusyAction('register');
    setError(null);
    setNotice(null);
    const matchingProbe =
      probe &&
      probe.nodeId === selectedNodeId &&
      probe.path === trimmedPath &&
      probe.result.allowed &&
      probe.result.canonicalPath
        ? probe.result.canonicalPath
        : trimmedPath;
    try {
      const registered = await client.registerWorkspace({
        nodeId: selectedNodeId,
        path: matchingProbe,
        displayName: workspaceName.trim() || undefined,
      });
      if (!mountedRef.current) return;
      setNotice(
        registered.created
          ? `Registered workspace "${registered.displayName}" (${registered.canonicalRoot}).`
          : `Workspace "${registered.displayName}" is already registered.`,
      );
      setDirectoryPath('');
      setWorkspaceName('');
      setProbe(null);
      onWorkspaceRegistered?.(registered);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(
        err instanceof Error ? err.message : 'Failed to register workspace.',
      );
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  };

  const originHint =
    serverOrigin ||
    (typeof window !== 'undefined' ? window.location.origin : 'https://cloud');
  const activeNodes = nodes.filter((node) => node.state === 'ACTIVE');
  const currentProbe =
    probe &&
    probe.nodeId === selectedNodeId &&
    probe.path === directoryPath.trim()
      ? probe.result
      : null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[calc(85vh_-_var(--web-shell-visual-viewport-inset-bottom,0px))] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Personal NAT Workers</DialogTitle>
          <DialogDescription>
            Connect your own laptop or home workstation behind NAT via outbound
            HTTPS/WSS. Only your account can bind and run sessions on your
            devices.
          </DialogDescription>
        </DialogHeader>

        {error && (
          <div
            role="alert"
            className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
          >
            {error}
          </div>
        )}
        {notice && (
          <div
            role="status"
            className="rounded-md border border-border bg-muted/60 px-3 py-2 text-sm"
          >
            {notice}
          </div>
        )}

        <section className="space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold">Connected Devices</h3>
            <Button
              size="sm"
              variant="outline"
              disabled={loading}
              onClick={() => void refreshNodes()}
            >
              {loading ? 'Refreshing...' : 'Refresh'}
            </Button>
          </div>
          {nodes.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No personal devices enrolled yet. Run{' '}
              <code>qwen worker connect --server {originHint}</code> on your
              machine, then approve the pairing code below.
            </p>
          ) : (
            <div className="space-y-2">
              {nodes.map((node) => (
                <div
                  key={node.nodeId}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3"
                >
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-sm">
                        {node.displayName}
                      </span>
                      <Badge
                        variant={
                          node.onlineState === 'ONLINE'
                            ? 'default'
                            : 'secondary'
                        }
                      >
                        {node.onlineState}
                      </Badge>
                      <Badge variant="outline">{node.platform}</Badge>
                    </div>
                    <div className="text-xs text-muted-foreground">
                      ID: <code>{node.nodeId}</code> · v{node.clientVersion}
                    </div>
                    {node.capabilities.length > 0 && (
                      <div className="flex flex-wrap gap-1 pt-1">
                        {node.capabilities.map((cap) => (
                          <Badge
                            key={cap}
                            variant="outline"
                            className="text-[11px]"
                          >
                            {cap}
                          </Badge>
                        ))}
                      </div>
                    )}
                    {node.allowedRoots.length > 0 && (
                      <div className="text-xs text-muted-foreground">
                        Roots: <code>{node.allowedRoots.join(', ')}</code>
                      </div>
                    )}
                  </div>
                  {node.state === 'ACTIVE' && (
                    <Button
                      size="sm"
                      variant="destructive"
                      disabled={busyAction !== null}
                      onClick={() => void handleRevoke(node.nodeId)}
                    >
                      {busyAction === `revoke:${node.nodeId}`
                        ? 'Revoking...'
                        : 'Revoke'}
                    </Button>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>

        <Separator />

        <section className="space-y-3">
          <h3 className="text-sm font-semibold">
            Approve CLI Pairing Code (Interactive)
          </h3>
          <form onSubmit={handleApprovePairing} className="space-y-2">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div>
                <Label htmlFor="pw-pairing-code">Pairing Code</Label>
                <Input
                  id="pw-pairing-code"
                  placeholder="ABCD-EFGH"
                  value={pairingCode}
                  onChange={(e) => setPairingCode(e.target.value)}
                />
              </div>
              <div>
                <Label htmlFor="pw-pairing-name">Device Name (optional)</Label>
                <Input
                  id="pw-pairing-name"
                  placeholder="My MacBook"
                  value={pairingName}
                  onChange={(e) => setPairingName(e.target.value)}
                />
              </div>
            </div>
            <Button
              type="submit"
              size="sm"
              disabled={!pairingCode.trim() || busyAction !== null}
            >
              {busyAction === 'approve'
                ? 'Approving...'
                : 'Approve Pairing Code'}
            </Button>
          </form>
        </section>

        <Separator />

        <section className="space-y-3">
          <h3 className="text-sm font-semibold">
            One-Time Enrollment Token (Headless / SSH / Docker)
          </h3>
          <div className="flex flex-wrap items-end gap-2">
            <div className="flex-1 min-w-[200px]">
              <Label htmlFor="pw-token-label">Device Label (optional)</Label>
              <Input
                id="pw-token-label"
                placeholder="Home Linux Box"
                value={tokenLabel}
                onChange={(e) => setTokenLabel(e.target.value)}
              />
            </div>
            <Button
              size="sm"
              variant="outline"
              disabled={busyAction !== null}
              onClick={() => void handleGenerateToken()}
            >
              {busyAction === 'token'
                ? 'Generating...'
                : 'Generate One-Time Enrollment Token'}
            </Button>
          </div>
          {issuedToken && (
            <div className="rounded-md border bg-muted/50 p-3 text-xs space-y-1">
              <div className="font-medium">
                Run this once on your machine (expires in 5 minutes):
              </div>
              <pre className="overflow-x-auto rounded bg-background p-2">
                {`qwen worker connect --server ${originHint} --enrollment-token ${issuedToken.enrollmentToken} --allow-dir ~/work`}
              </pre>
            </div>
          )}
        </section>

        <Separator />

        <section className="space-y-3">
          <h3 className="text-sm font-semibold">
            Register Local Directory as Workspace
          </h3>
          {activeNodes.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              Connect an active device first to register a directory.
            </p>
          ) : (
            <form onSubmit={handleRegisterWorkspace} className="space-y-2">
              <div>
                <Label htmlFor="pw-node-select">Device</Label>
                <select
                  id="pw-node-select"
                  className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm"
                  value={selectedNodeId}
                  onChange={(e) => {
                    cancelInFlightProbe();
                    setSelectedNodeId(e.target.value);
                    setProbe(null);
                  }}
                >
                  {activeNodes.map((node) => (
                    <option key={node.nodeId} value={node.nodeId}>
                      {node.displayName} ({node.onlineState})
                    </option>
                  ))}
                </select>
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div>
                  <Label htmlFor="pw-dir-path">Local Directory Path</Label>
                  <Input
                    id="pw-dir-path"
                    placeholder="/Users/you/projects/demo"
                    value={directoryPath}
                    onChange={(e) => {
                      cancelInFlightProbe();
                      setDirectoryPath(e.target.value);
                      setProbe(null);
                    }}
                  />
                </div>
                <div>
                  <Label htmlFor="pw-ws-name">Workspace Name (optional)</Label>
                  <Input
                    id="pw-ws-name"
                    placeholder="demo"
                    value={workspaceName}
                    onChange={(e) => setWorkspaceName(e.target.value)}
                  />
                </div>
              </div>
              {currentProbe && (
                <div className="rounded-md border px-3 py-2 text-xs">
                  {currentProbe.allowed ? (
                    <span>
                      Allowed directory:{' '}
                      {currentProbe.canonicalPath ?? directoryPath}
                    </span>
                  ) : (
                    <span className="text-destructive">
                      Blocked: {currentProbe.reason ?? 'Directory not allowed'}
                    </span>
                  )}
                </div>
              )}
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={
                    !selectedNodeId ||
                    !directoryPath.trim() ||
                    busyAction !== null
                  }
                  onClick={() => void handleCheckDirectory()}
                >
                  {busyAction === 'probe' ? 'Checking...' : 'Check Directory'}
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  disabled={
                    !selectedNodeId ||
                    !directoryPath.trim() ||
                    busyAction !== null
                  }
                >
                  {busyAction === 'register'
                    ? 'Registering...'
                    : 'Register Workspace'}
                </Button>
              </div>
            </form>
          )}
        </section>
      </DialogContent>
    </Dialog>
  );
}
