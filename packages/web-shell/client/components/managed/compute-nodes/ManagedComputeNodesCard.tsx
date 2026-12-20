/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { getDaemonToken } from '../../../config/daemon';
import { createDaemonRestRequest } from '../../../daemon/rest-request.js';
import { Badge } from '../../ui/badge';
import { Button } from '../../ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '../../ui/card';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../../ui/collapsible';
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
import { Textarea } from '../../ui/textarea';
import type {
  ManagedRuntimeNode,
  ManagedRuntimeNodeRegisterRequest,
  ManagedWorkspacePoolDecision,
  ManagedWorkspacePoolMember,
  ManagedWorkspacePoolMemberPage,
} from '../managed-agent-provider';
import { useComputeNodesCopy } from './managed-compute-nodes-messages';

export interface ManagedComputeNodesCardProps {
  request?: (path: string, init?: RequestInit) => Promise<Response>;
  refreshKey?: number;
}

const API_PREFIX = '/api/agent/web-shell/v1';

interface ApiErrorPayload {
  error?: string | { code?: string; message?: string };
  message?: string;
}

function formatGib(bytes: unknown): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0)
    return null;
  const gib = bytes / (1024 * 1024 * 1024);
  return `${gib >= 100 ? gib.toFixed(0) : gib.toFixed(1)} GiB`;
}

function extractTelemetryParts(node: ManagedRuntimeNode): string[] {
  const telemetry = node.telemetry;
  if (!telemetry || typeof telemetry !== 'object') return [];
  const parts: string[] = [];
  if (typeof telemetry['platform'] === 'string') {
    parts.push(telemetry['platform']);
  }
  if (typeof telemetry['cpuCount'] === 'number') {
    parts.push(`${telemetry['cpuCount']}c`);
  }
  const freeRam = formatGib(telemetry['freeMemBytes']);
  if (freeRam) parts.push(`${freeRam} RAM`);
  const freeDisk = formatGib(telemetry['totalRootFreeBytes']);
  if (freeDisk) parts.push(`${freeDisk} disk`);
  if (typeof telemetry['activeWorkers'] === 'number') {
    parts.push(`${telemetry['activeWorkers']}w`);
  }
  if (typeof telemetry['qwenVersion'] === 'string') {
    parts.push(`v${telemetry['qwenVersion']}`);
  }
  if (typeof telemetry['errorCode'] === 'string') {
    parts.push(`err:${telemetry['errorCode']}`);
  }
  return parts;
}

async function parseErrorMessage(
  response: Response,
  fallback: string,
): Promise<string> {
  try {
    const body = (await response.json()) as ApiErrorPayload;
    if (body.error && typeof body.error === 'object') {
      const prefix = body.error.code ? `[${body.error.code}] ` : '';
      return `${prefix}${body.error.message ?? fallback}`;
    }
    if (typeof body.error === 'string' && body.error) return body.error;
    if (typeof body.message === 'string' && body.message) return body.message;
  } catch {
    // Non-JSON error body
  }
  return `${fallback} (HTTP ${response.status})`;
}

function statusBadgeVariant(
  status?: ManagedRuntimeNode['status'],
): 'default' | 'secondary' | 'destructive' | 'outline' {
  if (status === 'ONLINE' || !status) return 'default';
  if (status === 'DRAINING') return 'secondary';
  if (status === 'OFFLINE') return 'destructive';
  return 'outline';
}

export function ManagedComputeNodesCard({
  request: injectedRequest,
  refreshKey = 0,
}: ManagedComputeNodesCardProps) {
  const copy = useComputeNodesCopy();
  const workspace = useWorkspace();
  const daemonClient = (workspace as { client?: DaemonClient }).client;
  const requester = useMemo(
    () =>
      injectedRequest ??
      createDaemonRestRequest(
        workspace.baseUrl,
        workspace.token || getDaemonToken(),
        daemonClient,
      ),
    [injectedRequest, workspace.baseUrl, workspace.token, daemonClient],
  );

  const [supported, setSupported] = useState<boolean | null>(null);
  const [nodes, setNodes] = useState<ManagedRuntimeNode[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyNodeId, setBusyNodeId] = useState<string | null>(null);

  // Add Node dialog state
  const [addOpen, setAddOpen] = useState(false);
  const [addBusy, setAddBusy] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const [nodeId, setNodeId] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [sshHost, setSshHost] = useState('');
  const [nodeExec, setNodeExec] = useState('/usr/bin/node');
  const [qwenEntry, setQwenEntry] = useState('/usr/local/bin/qwen');
  const [stateDir, setStateDir] = useState('');
  const [allowedRootsText, setAllowedRootsText] = useState('');
  const [maxSessions, setMaxSessions] = useState('16');
  const [maxTurns, setMaxTurns] = useState('8');

  // Workspace Pool panel state
  const [poolOpen, setPoolOpen] = useState(false);
  const [poolWorkspaceId, setPoolWorkspaceId] = useState('');
  const [poolMembers, setPoolMembers] = useState<ManagedWorkspacePoolMember[]>(
    [],
  );
  const [poolLoadedFor, setPoolLoadedFor] = useState<string | null>(null);
  const [poolDecision, setPoolDecision] =
    useState<ManagedWorkspacePoolDecision | null>(null);
  const [poolBusy, setPoolBusy] = useState(false);
  const [poolError, setPoolError] = useState<string | null>(null);
  const [bindNodeId, setBindNodeId] = useState('');
  const [bindMemberWs, setBindMemberWs] = useState('');
  const [bindRepoUrl, setBindRepoUrl] = useState('');
  const [bindWeight, setBindWeight] = useState('100');

  const abortRef = useRef<AbortController | null>(null);

  const postJson = useCallback(
    async <T,>(
      path: string,
      payload: Record<string, unknown>,
      signal?: AbortSignal,
    ): Promise<T> => {
      const response = await requester(`${API_PREFIX}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal,
      });
      if (!response.ok) {
        throw new Error(await parseErrorMessage(response, copy.loadFailed));
      }
      return (await response.json()) as T;
    },
    [requester, copy.loadFailed],
  );

  const loadNodes = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const response = await requester(`${API_PREFIX}/runtime-nodes/query`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (response.status === 404) {
        setSupported(false);
        setNodes([]);
        return;
      }
      if (!response.ok) {
        setSupported(true);
        setError(await parseErrorMessage(response, copy.loadFailed));
        return;
      }
      const page = (await response.json()) as {
        supported: boolean;
        data: ManagedRuntimeNode[];
      };
      setSupported(page.supported);
      setNodes(page.supported ? page.data : []);
    } catch (failure) {
      if (controller.signal.aborted) return;
      setSupported(true);
      setError(failure instanceof Error ? failure.message : copy.loadFailed);
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [requester, copy.loadFailed]);

  useEffect(() => {
    void loadNodes();
    return () => abortRef.current?.abort();
  }, [loadNodes, refreshKey]);

  const handleProbe = async (targetId: string) => {
    setBusyNodeId(targetId);
    setError(null);
    try {
      const updated = await postJson<ManagedRuntimeNode>(
        '/runtime-nodes/probe',
        { nodeId: targetId },
      );
      setNodes((prev) =>
        prev.map((item) => (item.nodeId === targetId ? updated : item)),
      );
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : copy.loadFailed);
    } finally {
      setBusyNodeId(null);
    }
  };

  const handleToggleDrain = async (node: ManagedRuntimeNode) => {
    const nextStatus = node.status === 'DRAINING' ? 'ONLINE' : 'DRAINING';
    setBusyNodeId(node.nodeId);
    setError(null);
    try {
      const updated = await postJson<ManagedRuntimeNode>(
        '/runtime-nodes/update',
        { nodeId: node.nodeId, status: nextStatus },
      );
      setNodes((prev) =>
        prev.map((item) => (item.nodeId === node.nodeId ? updated : item)),
      );
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : copy.loadFailed);
    } finally {
      setBusyNodeId(null);
    }
  };

  const handleRemove = async (targetId: string) => {
    setBusyNodeId(targetId);
    setError(null);
    try {
      await postJson('/runtime-nodes/remove', { nodeId: targetId });
      setNodes((prev) => prev.filter((item) => item.nodeId !== targetId));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : copy.loadFailed);
    } finally {
      setBusyNodeId(null);
    }
  };

  const handleRegisterSubmit = async (
    event: React.FormEvent<HTMLFormElement>,
  ) => {
    event.preventDefault();
    const roots = allowedRootsText
      .split(/[\n,]/)
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    const payload: ManagedRuntimeNodeRegisterRequest = {
      nodeId: nodeId.trim(),
      ...(displayName.trim() ? { displayName: displayName.trim() } : {}),
      sshHost: sshHost.trim(),
      nodeExecutable: nodeExec.trim(),
      qwenEntry: qwenEntry.trim(),
      stateDirectory: stateDir.trim(),
      allowedRoots: roots,
      ...(Number.parseInt(maxSessions, 10) > 0
        ? { maxSessions: Number.parseInt(maxSessions, 10) }
        : {}),
      ...(Number.parseInt(maxTurns, 10) > 0
        ? { maxConcurrentTurns: Number.parseInt(maxTurns, 10) }
        : {}),
    };
    setAddBusy(true);
    setAddError(null);
    try {
      const created = await postJson<ManagedRuntimeNode>(
        '/runtime-nodes/register',
        payload as unknown as Record<string, unknown>,
      );
      setNodes((prev) =>
        [...prev.filter((n) => n.nodeId !== created.nodeId), created].sort(
          (a, b) => a.nodeId.localeCompare(b.nodeId),
        ),
      );
      setAddOpen(false);
      setNodeId('');
      setDisplayName('');
      setSshHost('');
      setStateDir('');
      setAllowedRootsText('');
    } catch (failure) {
      setAddError(failure instanceof Error ? failure.message : copy.loadFailed);
    } finally {
      setAddBusy(false);
    }
  };

  const handleLoadPool = async () => {
    const cleanId = poolWorkspaceId.trim();
    if (!cleanId) return;
    setPoolBusy(true);
    setPoolError(null);
    setPoolDecision(null);
    try {
      const page = await postJson<ManagedWorkspacePoolMemberPage>(
        '/workspace-pools/query',
        { poolWorkspaceId: cleanId },
      );
      setPoolMembers(page.data);
      setPoolLoadedFor(cleanId);
    } catch (failure) {
      setPoolError(
        failure instanceof Error ? failure.message : copy.loadFailed,
      );
    } finally {
      setPoolBusy(false);
    }
  };

  const handlePreviewPlacement = async () => {
    const cleanId = poolWorkspaceId.trim();
    if (!cleanId) return;
    setPoolBusy(true);
    setPoolError(null);
    try {
      const decision = await postJson<ManagedWorkspacePoolDecision>(
        '/workspace-pools/select',
        { poolWorkspaceId: cleanId },
      );
      setPoolDecision(decision);
    } catch (failure) {
      setPoolDecision(null);
      setPoolError(
        failure instanceof Error ? failure.message : copy.loadFailed,
      );
    } finally {
      setPoolBusy(false);
    }
  };

  const handleBindMember = async () => {
    const cleanPool = poolWorkspaceId.trim();
    const cleanNode = bindNodeId.trim();
    const cleanMemberWs = bindMemberWs.trim();
    if (!cleanPool || !cleanNode || !cleanMemberWs) return;
    setPoolBusy(true);
    setPoolError(null);
    try {
      const weight = Number.parseInt(bindWeight, 10);
      const bound = await postJson<ManagedWorkspacePoolMember>(
        '/workspace-pools/bind',
        {
          poolWorkspaceId: cleanPool,
          nodeId: cleanNode,
          memberWorkspaceId: cleanMemberWs,
          ...(bindRepoUrl.trim() ? { repoUrl: bindRepoUrl.trim() } : {}),
          ...(Number.isFinite(weight) && weight >= 1
            ? { priorityWeight: weight }
            : {}),
        },
      );
      setPoolMembers((prev) => [
        ...prev.filter((m) => m.nodeId !== bound.nodeId),
        bound,
      ]);
      setPoolLoadedFor(cleanPool);
      setBindNodeId('');
      setBindMemberWs('');
      setBindRepoUrl('');
    } catch (failure) {
      setPoolError(
        failure instanceof Error ? failure.message : copy.loadFailed,
      );
    } finally {
      setPoolBusy(false);
    }
  };

  const handleUnbindMember = async (targetNodeId: string) => {
    const cleanPool = poolLoadedFor ?? poolWorkspaceId.trim();
    if (!cleanPool) return;
    setPoolBusy(true);
    setPoolError(null);
    try {
      await postJson('/workspace-pools/unbind', {
        poolWorkspaceId: cleanPool,
        nodeId: targetNodeId,
      });
      setPoolMembers((prev) => prev.filter((m) => m.nodeId !== targetNodeId));
      setPoolDecision(null);
    } catch (failure) {
      setPoolError(
        failure instanceof Error ? failure.message : copy.loadFailed,
      );
    } finally {
      setPoolBusy(false);
    }
  };

  if (supported === false) return null;

  const statusLabel = (status?: ManagedRuntimeNode['status']) => {
    if (status === 'DRAINING') return copy.statusDraining;
    if (status === 'OFFLINE') return copy.statusOffline;
    if (status === 'DISABLED') return copy.statusDisabled;
    return copy.statusOnline;
  };

  return (
    <Card
      className="mt-3 border-border bg-card text-card-foreground"
      data-testid="managed-compute-nodes-card"
    >
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-2 pb-3">
        <div className="space-y-0.5">
          <CardTitle className="text-sm font-semibold">{copy.title}</CardTitle>
          <CardDescription className="text-xs text-muted-foreground">
            {copy.subtitle}
          </CardDescription>
        </div>
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={loading}
            onClick={() => void loadNodes()}
          >
            {copy.refresh}
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={() => {
              setAddError(null);
              setAddOpen(true);
            }}
          >
            {copy.addNode}
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-3 pt-0">
        {error && (
          <p
            role="alert"
            className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
          >
            {error}
          </p>
        )}

        {loading && nodes.length === 0 ? (
          <p className="text-xs text-muted-foreground">{copy.loading}</p>
        ) : nodes.length === 0 ? (
          <p className="text-xs text-muted-foreground">{copy.empty}</p>
        ) : (
          <div className="divide-y divide-border rounded-md border border-border">
            {nodes.map((node) => {
              const isDynamic = node.source === 'dynamic';
              const isBusy = busyNodeId === node.nodeId;
              const telemetryParts = extractTelemetryParts(node);
              return (
                <div
                  key={node.nodeId}
                  data-testid={`compute-node-row-${node.nodeId}`}
                  className="flex flex-col gap-2 px-3 py-2 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs font-medium text-foreground">
                        {node.displayName}
                      </span>
                      <code className="rounded bg-muted px-1 py-0.5 text-xs text-muted-foreground">
                        {node.nodeId}
                      </code>
                      <Badge variant={statusBadgeVariant(node.status)}>
                        {statusLabel(node.status)}
                      </Badge>
                      <Badge variant="outline">
                        {isDynamic ? copy.sourceDynamic : copy.sourceStatic}
                      </Badge>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                      <span>
                        {copy.limits(node.maxSessions, node.maxConcurrentTurns)}
                      </span>
                      {telemetryParts.length > 0 && (
                        <span>{copy.telemetry(telemetryParts)}</span>
                      )}
                    </div>
                  </div>
                  {isDynamic && (
                    <div className="flex items-center gap-1">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={isBusy}
                        onClick={() => void handleProbe(node.nodeId)}
                      >
                        {isBusy ? copy.probing : copy.probe}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={isBusy}
                        onClick={() => void handleToggleDrain(node)}
                      >
                        {node.status === 'DRAINING' ? copy.enable : copy.drain}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={isBusy}
                        onClick={() => void handleRemove(node.nodeId)}
                      >
                        {copy.remove}
                      </Button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        <Collapsible open={poolOpen} onOpenChange={setPoolOpen}>
          <CollapsibleTrigger asChild>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-xs text-muted-foreground"
            >
              {poolOpen ? '▾ ' : '▸ '}
              {copy.poolTitle}
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent className="mt-2 min-w-0 space-y-2 overflow-hidden rounded-md border border-border p-2.5">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <Input
                value={poolWorkspaceId}
                onChange={(e) => setPoolWorkspaceId(e.target.value)}
                placeholder={copy.poolWorkspacePlaceholder}
                aria-label={copy.poolWorkspacePlaceholder}
                className="h-8 w-full min-w-0 text-xs sm:max-w-xs"
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={poolBusy || !poolWorkspaceId.trim()}
                onClick={() => void handleLoadPool()}
              >
                {copy.poolLoad}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={poolBusy || !poolWorkspaceId.trim()}
                onClick={() => void handlePreviewPlacement()}
              >
                {copy.poolPreview}
              </Button>
            </div>

            {poolError && (
              <p
                role="alert"
                className="rounded border border-destructive/40 bg-destructive/10 px-2 py-1 text-xs text-destructive"
              >
                {poolError}
              </p>
            )}

            {poolDecision && (
              <div
                data-testid="pool-placement-decision"
                className="min-w-0 space-y-1 rounded border border-border bg-muted/40 p-2 text-xs"
              >
                <div className="break-all font-medium text-foreground">
                  {copy.poolSelected(
                    poolDecision.selectedNodeId,
                    poolDecision.selectedWorkspaceId,
                    poolDecision.score,
                  )}
                </div>
                <div className="space-y-0.5 text-muted-foreground">
                  {poolDecision.candidates.map((cand) => (
                    <div
                      key={cand.nodeId}
                      className="flex flex-wrap items-center justify-between gap-2"
                    >
                      <span>
                        <code>{cand.nodeId}</code> · {cand.activeSessions}/
                        {cand.maxSessions}s · {cand.activeTurns}/
                        {cand.maxConcurrentTurns}t · w={cand.priorityWeight}
                      </span>
                      <span>
                        {cand.eligible
                          ? copy.poolCandidateEligible(cand.score ?? 0)
                          : copy.poolCandidateIneligible(
                              cand.reason ?? 'unknown',
                            )}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {poolLoadedFor &&
              (poolMembers.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  {copy.poolEmpty}
                </p>
              ) : (
                <div className="divide-y divide-border rounded border border-border">
                  {poolMembers.map((member) => (
                    <div
                      key={member.nodeId}
                      className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 text-xs"
                    >
                      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                        <code>{member.nodeId}</code>
                        <Badge variant="outline">{member.mirrorState}</Badge>
                        <span className="break-all text-muted-foreground">
                          {member.memberWorkspaceId} · w={member.priorityWeight}
                        </span>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={poolBusy}
                        onClick={() => void handleUnbindMember(member.nodeId)}
                      >
                        {copy.poolUnbind}
                      </Button>
                    </div>
                  ))}
                </div>
              ))}

            <div className="grid grid-cols-1 gap-1.5 pt-1 sm:grid-cols-5">
              <Input
                value={bindNodeId}
                onChange={(e) => setBindNodeId(e.target.value)}
                placeholder={copy.poolNodePlaceholder}
                aria-label={copy.poolNodePlaceholder}
                className="h-8 text-xs"
              />
              <Input
                value={bindMemberWs}
                onChange={(e) => setBindMemberWs(e.target.value)}
                placeholder={copy.poolMemberWsPlaceholder}
                aria-label={copy.poolMemberWsPlaceholder}
                className="h-8 text-xs"
              />
              <Input
                value={bindRepoUrl}
                onChange={(e) => setBindRepoUrl(e.target.value)}
                placeholder={copy.poolRepoPlaceholder}
                aria-label={copy.poolRepoPlaceholder}
                className="h-8 text-xs"
              />
              <Input
                value={bindWeight}
                onChange={(e) => setBindWeight(e.target.value)}
                placeholder={copy.poolWeightPlaceholder}
                aria-label={copy.poolWeightPlaceholder}
                className="h-8 text-xs"
              />
              <Button
                type="button"
                size="sm"
                disabled={
                  poolBusy ||
                  !poolWorkspaceId.trim() ||
                  !bindNodeId.trim() ||
                  !bindMemberWs.trim()
                }
                onClick={() => void handleBindMember()}
              >
                {copy.poolBind}
              </Button>
            </div>
          </CollapsibleContent>
        </Collapsible>
      </CardContent>

      <Dialog
        open={addOpen}
        onOpenChange={(next) => {
          if (!addBusy) setAddOpen(next);
        }}
      >
        <DialogContent showCloseButton={!addBusy}>
          <form onSubmit={(e) => void handleRegisterSubmit(e)}>
            <DialogHeader>
              <DialogTitle>{copy.addTitle}</DialogTitle>
              <DialogDescription>{copy.addDescription}</DialogDescription>
            </DialogHeader>
            <div className="my-3 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="compute-node-id">{copy.nodeIdLabel}</Label>
                <Input
                  id="compute-node-id"
                  required
                  value={nodeId}
                  onChange={(e) => setNodeId(e.target.value)}
                  placeholder="build-01"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="compute-node-name">
                  {copy.displayNameLabel}
                </Label>
                <Input
                  id="compute-node-name"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="Build Box 01"
                />
              </div>
              <div className="space-y-1 sm:col-span-2">
                <Label htmlFor="compute-node-ssh">{copy.sshHostLabel}</Label>
                <Input
                  id="compute-node-ssh"
                  required
                  value={sshHost}
                  onChange={(e) => setSshHost(e.target.value)}
                  placeholder="dev@10.0.0.21"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="compute-node-exec">{copy.nodeExecLabel}</Label>
                <Input
                  id="compute-node-exec"
                  required
                  value={nodeExec}
                  onChange={(e) => setNodeExec(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="compute-node-qwen">{copy.qwenEntryLabel}</Label>
                <Input
                  id="compute-node-qwen"
                  required
                  value={qwenEntry}
                  onChange={(e) => setQwenEntry(e.target.value)}
                />
              </div>
              <div className="space-y-1 sm:col-span-2">
                <Label htmlFor="compute-node-state">{copy.stateDirLabel}</Label>
                <Input
                  id="compute-node-state"
                  required
                  value={stateDir}
                  onChange={(e) => setStateDir(e.target.value)}
                  placeholder="/var/lib/qwen-state/build-01"
                />
              </div>
              <div className="space-y-1 sm:col-span-2">
                <Label htmlFor="compute-node-roots">
                  {copy.allowedRootsLabel}
                </Label>
                <Textarea
                  id="compute-node-roots"
                  required
                  rows={2}
                  value={allowedRootsText}
                  onChange={(e) => setAllowedRootsText(e.target.value)}
                  placeholder="/data/work"
                />
                <p className="text-xs text-muted-foreground">
                  {copy.allowedRootsHint}
                </p>
              </div>
              <div className="space-y-1">
                <Label htmlFor="compute-node-max-sessions">
                  {copy.maxSessionsLabel}
                </Label>
                <Input
                  id="compute-node-max-sessions"
                  type="number"
                  min={1}
                  max={1024}
                  value={maxSessions}
                  onChange={(e) => setMaxSessions(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="compute-node-max-turns">
                  {copy.maxTurnsLabel}
                </Label>
                <Input
                  id="compute-node-max-turns"
                  type="number"
                  min={1}
                  max={512}
                  value={maxTurns}
                  onChange={(e) => setMaxTurns(e.target.value)}
                />
              </div>
            </div>
            {addError && (
              <p
                role="alert"
                className="mb-3 rounded border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
              >
                {addError}
              </p>
            )}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={addBusy}
                onClick={() => setAddOpen(false)}
              >
                {copy.cancel}
              </Button>
              <Button type="submit" disabled={addBusy}>
                {addBusy ? copy.registering : copy.registerSubmit}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
