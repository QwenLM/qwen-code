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
  const [submittingPairing, setSubmittingPairing] = React.useState(false);

  const [issuedToken, setIssuedToken] =
    React.useState<PersonalWorkerEnrollmentTokenView | null>(null);
  const [issuingToken, setIssuingToken] = React.useState(false);

  const [selectedNodeId, setSelectedNodeId] = React.useState<string>('');
  const [directoryPath, setDirectoryPath] = React.useState('');
  const [workspaceName, setWorkspaceName] = React.useState('');
  const [probe, setProbe] =
    React.useState<PersonalWorkerDirectoryProbeView | null>(null);
  const [probing, setProbing] = React.useState(false);
  const [registering, setRegistering] = React.useState(false);
  const [revokingNodeId, setRevokingNodeId] = React.useState<string | null>(
    null,
  );
  const revokingRef = React.useRef<string | null>(null);

  const refreshNodes = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await client.listNodes(false);
      setNodes(result.nodes);
      setSelectedNodeId((prev) => {
        if (prev && result.nodes.some((n) => n.nodeId === prev)) {
          return prev;
        }
        const firstOnline = result.nodes.find(
          (n) => n.onlineState === 'ONLINE',
        );
        return firstOnline?.nodeId ?? result.nodes[0]?.nodeId ?? '';
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [client]);

  React.useEffect(() => {
    if (open) {
      void refreshNodes();
    }
  }, [open, refreshNodes]);

  const handleApprovePairing = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!pairingCode.trim() || submittingPairing) return;
    setSubmittingPairing(true);
    setError(null);
    setNotice(null);
    try {
      const approved = await client.approvePairing(
        pairingCode.trim(),
        pairingName.trim() || undefined,
      );
      setPairingCode('');
      setPairingName('');
      setNotice(`Approved device "${approved.displayName}".`);
      await refreshNodes();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmittingPairing(false);
    }
  };

  const handleCreateToken = async () => {
    if (issuingToken) return;
    setIssuingToken(true);
    setError(null);
    setNotice(null);
    try {
      const token = await client.createEnrollmentToken(
        pairingName.trim() || undefined,
      );
      setIssuedToken(token);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIssuingToken(false);
    }
  };

  const handleRevoke = async (nodeId: string) => {
    if (revokingRef.current === nodeId) return;
    revokingRef.current = nodeId;
    setRevokingNodeId(nodeId);
    setError(null);
    setNotice(null);
    try {
      await client.revokeNode(nodeId);
      setNotice(`Revoked device ${nodeId}.`);
      await refreshNodes();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (revokingRef.current === nodeId) {
        revokingRef.current = null;
      }
      setRevokingNodeId((curr) => (curr === nodeId ? null : curr));
    }
  };

  const handleCheckDirectory = async () => {
    if (!selectedNodeId || !directoryPath.trim() || probing) return;
    setProbing(true);
    setError(null);
    setProbe(null);
    try {
      const result = await client.checkDirectory(
        selectedNodeId,
        directoryPath.trim(),
      );
      setProbe(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setProbing(false);
    }
  };

  const handleRegisterWorkspace = async () => {
    if (!selectedNodeId || !directoryPath.trim() || registering) return;
    setRegistering(true);
    setError(null);
    setNotice(null);
    try {
      const registered = await client.registerWorkspace({
        nodeId: selectedNodeId,
        path: probe?.canonicalPath ?? directoryPath.trim(),
        displayName: workspaceName.trim() || undefined,
      });
      setDirectoryPath('');
      setWorkspaceName('');
      setProbe(null);
      setNotice(
        `Registered Workspace "${registered.displayName}" (${registered.canonicalRoot}).`,
      );
      onWorkspaceRegistered?.(registered);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRegistering(false);
    }
  };

  const resolvedOrigin =
    serverOrigin ||
    (typeof window !== 'undefined' ? window.location.origin : '');
  const selectedNode = nodes.find((n) => n.nodeId === selectedNodeId);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[calc(100vw-2rem)] max-w-2xl sm:max-w-2xl max-h-[85vh] overflow-y-auto overflow-x-hidden p-6">
        <DialogHeader>
          <DialogTitle>Personal NAT Workers</DialogTitle>
          <DialogDescription>
            Connect machines behind NAT via outbound HTTPS and bind local
            directories as private Workspaces.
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
            className="rounded-md border border-border bg-muted px-3 py-2 text-sm text-foreground"
          >
            {notice}
          </div>
        )}

        <section className="space-y-2">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-medium">Connected Devices</h3>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void refreshNodes()}
              disabled={loading}
            >
              {loading ? 'Refreshing...' : 'Refresh'}
            </Button>
          </div>
          {nodes.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No personal devices enrolled yet. Run{' '}
              <code>
                qwen worker connect --server {resolvedOrigin || '<url>'}
              </code>{' '}
              on your machine.
            </p>
          ) : (
            <ul className="space-y-2">
              {nodes.map((node) => (
                <li
                  key={node.nodeId}
                  className="flex items-center justify-between gap-2 rounded-md border border-border px-3 py-2"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium">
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
                    </div>
                    <div className="truncate text-xs text-muted-foreground">
                      {node.nodeId} · {node.platform || 'unknown'} · v
                      {node.clientVersion || '0'}
                    </div>
                    {node.capabilities.length > 0 && (
                      <div className="flex flex-wrap gap-1 pt-0.5">
                        {node.capabilities.map((cap) => (
                          <Badge
                            key={cap}
                            variant="outline"
                            className="text-[10px] px-1.5 py-0"
                          >
                            {cap}
                          </Badge>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <Button
                      type="button"
                      variant={
                        selectedNodeId === node.nodeId ? 'default' : 'outline'
                      }
                      size="sm"
                      onClick={() => {
                        setSelectedNodeId(node.nodeId);
                        setProbe(null);
                      }}
                    >
                      {selectedNodeId === node.nodeId ? 'Selected' : 'Select'}
                    </Button>
                    <Button
                      type="button"
                      variant="destructive"
                      size="sm"
                      disabled={revokingNodeId === node.nodeId}
                      onClick={() => void handleRevoke(node.nodeId)}
                    >
                      {revokingNodeId === node.nodeId
                        ? 'Revoking...'
                        : 'Revoke'}
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        <Separator />

        <section className="space-y-3">
          <h3 className="text-sm font-medium">Pair a Device</h3>
          <form onSubmit={handleApprovePairing} className="space-y-2">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="pw-pairing-code">Pairing Code</Label>
                <Input
                  id="pw-pairing-code"
                  placeholder="ABCD-EFGH"
                  value={pairingCode}
                  onChange={(e) => setPairingCode(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="pw-device-name">Device Name (optional)</Label>
                <Input
                  id="pw-device-name"
                  placeholder="MacBook Pro"
                  value={pairingName}
                  onChange={(e) => setPairingName(e.target.value)}
                />
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="submit"
                size="sm"
                disabled={!pairingCode.trim() || submittingPairing}
              >
                {submittingPairing ? 'Approving...' : 'Approve Pairing Code'}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void handleCreateToken()}
                disabled={issuingToken}
              >
                {issuingToken
                  ? 'Generating...'
                  : 'Generate One-Time Enrollment Token'}
              </Button>
            </div>
          </form>

          {issuedToken && (
            <div className="rounded-md border border-border bg-muted p-2.5 text-xs space-y-1">
              <div className="font-medium">One-Time CLI Enrollment Command</div>
              <code className="block break-all">
                qwen worker connect --server {resolvedOrigin || '<server-url>'}{' '}
                --token {issuedToken.enrollmentToken}
              </code>
            </div>
          )}
        </section>

        <Separator />

        <section className="space-y-2">
          <h3 className="text-sm font-medium">
            Register Local Directory as Workspace
          </h3>
          {selectedNode ? (
            <div className="space-y-2">
              <p className="text-xs text-muted-foreground">
                Target device: <strong>{selectedNode.displayName}</strong> (
                {selectedNode.onlineState})
              </p>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="pw-dir-path">Local Directory Path</Label>
                  <Input
                    id="pw-dir-path"
                    placeholder="/Users/me/projects/app"
                    value={directoryPath}
                    onChange={(e) => {
                      setDirectoryPath(e.target.value);
                      setProbe(null);
                    }}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="pw-ws-name">Workspace Name (optional)</Label>
                  <Input
                    id="pw-ws-name"
                    placeholder="My App"
                    value={workspaceName}
                    onChange={(e) => setWorkspaceName(e.target.value)}
                  />
                </div>
              </div>
              {probe && (
                <div className="rounded-md border border-border bg-muted px-2.5 py-1.5 text-xs">
                  {probe.allowed
                    ? `Allowed directory: ${probe.canonicalPath}`
                    : `Refused: ${probe.reason ?? 'not allowed'}`}
                </div>
              )}
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void handleCheckDirectory()}
                  disabled={
                    !directoryPath.trim() ||
                    probing ||
                    selectedNode.onlineState !== 'ONLINE'
                  }
                >
                  {probing ? 'Checking...' : 'Check Directory'}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  onClick={() => void handleRegisterWorkspace()}
                  disabled={
                    !directoryPath.trim() ||
                    registering ||
                    selectedNode.onlineState !== 'ONLINE' ||
                    (probe !== null && !probe.allowed)
                  }
                >
                  {registering ? 'Registering...' : 'Register Workspace'}
                </Button>
              </div>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              Pair and start a personal worker device first to register a local
              directory.
            </p>
          )}
        </section>
      </DialogContent>
    </Dialog>
  );
}
