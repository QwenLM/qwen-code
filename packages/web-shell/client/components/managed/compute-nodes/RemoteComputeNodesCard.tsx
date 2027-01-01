/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as React from 'react';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { ChevronDownIcon, ChevronRightIcon } from 'lucide-react';
import { getDaemonToken } from '../../../config/daemon';
import { createDaemonRestRequest } from '../../../daemon/rest-request.js';
import { withActionTimeout } from '../../../utils/action-timeout';
import { composeSignals } from '../../../utils/compose-signals';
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
import { Input } from '../../ui/input';
import {
  formatWorkerGatewayError,
  useComputeNodesMessages,
  type ComputeNodesMessages,
} from './compute-nodes-messages';
import {
  createWorkerGatewayClient,
  formatCapacityBytes,
  isCandidateEligible,
  isWorkerGatewayClientError,
  resolveEffectiveNodeWorkspaceMode,
  type EffectiveExternalWorkspaceMode,
  type PersonalWorkspaceRecord,
  type PlacementPreviewCandidate,
  type PlacementPreviewResponse,
  type WorkerGatewayClient,
  type WorkerGatewayNode,
  type WorkerGatewayRequester,
} from './worker-gateway-client';
import { FleetActivity, FleetResources } from './FleetResources';
import { WorkerPairingDialog } from './WorkerPairingDialog';
import { WorkerWorkspaceBindDialog } from './WorkerWorkspaceBindDialog';
import {
  describeWorkerNodeVersion,
  notifyPersonalWorkerCatalogRefresh,
} from './personal-worker-workspace-meta';
import { useWorkerWorkspaceMessages } from './worker-workspace-messages';

export interface RemoteComputeNodesCardProps {
  readonly client?: WorkerGatewayClient;
  readonly request?: WorkerGatewayRequester;
  readonly baseUrl?: string;
  readonly gatewayOrigin?: string;
  readonly refreshKey?: number;
  readonly alwaysVisible?: boolean;
  readonly fleetOnly?: boolean;
  readonly pollingPaused?: boolean;
  readonly expectedClientVersion?: string;
  readonly onWorkspaceCreated?: (workspace: PersonalWorkspaceRecord) => void;
}

type NodeDisplayState = 'ONLINE' | 'DRAINING' | 'OFFLINE' | 'REVOKED';

function encodeHostLabel(nodeId: string): string {
  return Array.from(nodeId, (char) => char.codePointAt(0)!.toString(16)).join(
    '-',
  );
}

function resolveNodeDisplayState(node: WorkerGatewayNode): NodeDisplayState {
  if (node.status === 'REVOKED') return 'REVOKED';
  if (node.draining === true) return 'DRAINING';
  if (node.online || node.onlineState === 'ONLINE') return 'ONLINE';
  return 'OFFLINE';
}

function nodeBadgeVariant(
  state: NodeDisplayState,
): 'default' | 'secondary' | 'destructive' | 'outline' {
  if (state === 'ONLINE') return 'default';
  if (state === 'DRAINING') return 'secondary';
  if (state === 'OFFLINE') return 'destructive';
  return 'outline';
}

function nodeStateLabel(
  state: NodeDisplayState,
  copy: ComputeNodesMessages,
): string {
  switch (state) {
    case 'ONLINE':
      return copy.statusOnline;
    case 'DRAINING':
      return copy.statusDraining;
    case 'OFFLINE':
      return copy.statusOffline;
    default:
      return copy.statusRevoked;
  }
}

function renderEffectiveExecutionBadge(
  mode: EffectiveExternalWorkspaceMode,
  copy: ComputeNodesMessages,
  dataAttr: 'data-node-execution-mode' | 'data-bound-workspace-execution-mode',
): React.ReactNode {
  if (mode === 'unknown') {
    return null;
  }
  const isShellEnabled = mode === 'files-and-shell';
  const label = isShellEnabled
    ? copy.effectiveModeFilesAndShell
    : copy.effectiveModeFilesOnly;
  const hint =
    mode === 'files-and-shell'
      ? copy.effectiveModeFilesAndShellHint
      : mode === 'files-only-workspace-isolation'
        ? copy.effectiveModeWorkspaceIsolationHint
        : mode === 'files-only-server-disabled'
          ? copy.effectiveModeServerDisabledHint
          : copy.effectiveModeNodeDisabledHint;
  const attrs = { [dataAttr]: mode };
  return (
    <Badge
      variant={isShellEnabled ? 'secondary' : 'outline'}
      title={hint}
      {...attrs}
    >
      {label}
    </Badge>
  );
}

function buildCapacityParts(
  node: WorkerGatewayNode,
  copy: ComputeNodesMessages,
): string[] {
  const parts: string[] = [];
  if (typeof node.cpuCores === 'number' && Number.isFinite(node.cpuCores)) {
    parts.push(`${node.cpuCores}c`);
  }
  const freeRam = formatCapacityBytes(node.memoryFreeBytes);
  if (freeRam) parts.push(`${freeRam} RAM`);
  const freeDisk = formatCapacityBytes(node.diskFreeBytes);
  if (freeDisk) parts.push(`${freeDisk} disk`);
  if (typeof node.maxSessions === 'number' && node.maxSessions > 0) {
    parts.push(copy.capacitySessions(node.activeSessions, node.maxSessions));
  }
  if (typeof node.maxTurns === 'number' && node.maxTurns > 0) {
    parts.push(copy.capacityTurns(node.activeTurns, node.maxTurns));
  }
  if (typeof node.weight === 'number' && Number.isFinite(node.weight)) {
    parts.push(copy.capacityWeight(node.weight));
  }
  return parts;
}

function buildCandidateMetrics(
  candidate: PlacementPreviewCandidate,
  copy: ComputeNodesMessages,
): string[] {
  const parts: string[] = [];
  if (typeof candidate.maxSessions === 'number' && candidate.maxSessions > 0) {
    parts.push(
      copy.capacitySessions(candidate.activeSessions, candidate.maxSessions),
    );
  }
  if (typeof candidate.maxTurns === 'number' && candidate.maxTurns > 0) {
    parts.push(copy.capacityTurns(candidate.activeTurns, candidate.maxTurns));
  }
  if (typeof candidate.cpuCores === 'number') {
    parts.push(`${candidate.cpuCores}c`);
  }
  const freeRam = formatCapacityBytes(candidate.memoryFreeBytes);
  if (freeRam) parts.push(`${freeRam} RAM`);
  if (typeof candidate.weight === 'number') {
    parts.push(copy.capacityWeight(candidate.weight));
  }
  return parts;
}

export const RemoteComputeNodesCard = React.forwardRef<
  HTMLDivElement,
  RemoteComputeNodesCardProps
>(function RemoteComputeNodesCard(props, ref) {
  if (props.client || props.request || props.baseUrl !== undefined) {
    return <RemoteComputeNodesDirectCard ref={ref} {...props} />;
  }
  return <RemoteComputeNodesDaemonCard ref={ref} {...props} />;
});

function CardAlert({ children }: { children: string }) {
  return (
    <p
      role="alert"
      className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
    >
      {children}
    </p>
  );
}

const RemoteComputeNodesDirectCard = React.forwardRef<
  HTMLDivElement,
  RemoteComputeNodesCardProps
>(function RemoteComputeNodesDirectCard(
  {
    client: injectedClient,
    request,
    baseUrl,
    gatewayOrigin,
    refreshKey = 0,
    alwaysVisible = false,
    fleetOnly,
    pollingPaused = false,
    expectedClientVersion,
    onWorkspaceCreated,
  },
  ref,
) {
  const client = useMemo(
    () =>
      injectedClient ??
      createWorkerGatewayClient({
        baseUrl,
        request,
      }),
    [injectedClient, baseUrl, request],
  );
  const resolvedOrigin =
    gatewayOrigin ??
    (baseUrl ||
      (typeof window !== 'undefined' ? window.location.origin : undefined));
  return (
    <RemoteComputeNodesCardBody
      ref={ref}
      client={client}
      gatewayOrigin={resolvedOrigin}
      refreshKey={refreshKey}
      alwaysVisible={alwaysVisible}
      fleetOnly={fleetOnly}
      pollingPaused={pollingPaused}
      expectedClientVersion={expectedClientVersion}
      onWorkspaceCreated={onWorkspaceCreated}
    />
  );
});

const RemoteComputeNodesDaemonCard = React.forwardRef<
  HTMLDivElement,
  RemoteComputeNodesCardProps
>(function RemoteComputeNodesDaemonCard(
  {
    gatewayOrigin,
    refreshKey = 0,
    alwaysVisible = false,
    fleetOnly,
    pollingPaused = false,
    expectedClientVersion,
    onWorkspaceCreated,
  },
  ref,
) {
  const workspace = useWorkspace();
  const daemonClient = (workspace as { client?: DaemonClient }).client;
  const requester = useMemo(
    () =>
      createDaemonRestRequest(
        workspace.baseUrl,
        workspace.token || getDaemonToken(),
        daemonClient,
      ),
    [workspace.baseUrl, workspace.token, daemonClient],
  );
  const client = useMemo(
    () => createWorkerGatewayClient({ request: requester }),
    [requester],
  );
  const resolvedOrigin =
    gatewayOrigin ??
    (workspace.baseUrl ||
      (typeof window !== 'undefined' ? window.location.origin : undefined));

  return (
    <RemoteComputeNodesCardBody
      ref={ref}
      client={client}
      gatewayOrigin={resolvedOrigin}
      refreshKey={refreshKey}
      alwaysVisible={alwaysVisible}
      fleetOnly={fleetOnly}
      pollingPaused={pollingPaused}
      expectedClientVersion={expectedClientVersion}
      onWorkspaceCreated={onWorkspaceCreated}
    />
  );
});

interface RemoteComputeNodesCardBodyProps {
  readonly client: WorkerGatewayClient;
  readonly gatewayOrigin?: string;
  readonly refreshKey: number;
  readonly alwaysVisible: boolean;
  readonly fleetOnly?: boolean;
  readonly pollingPaused: boolean;
  readonly expectedClientVersion?: string;
  readonly onWorkspaceCreated?: (workspace: PersonalWorkspaceRecord) => void;
}

const RemoteComputeNodesCardBody = React.forwardRef<
  HTMLDivElement,
  RemoteComputeNodesCardBodyProps
>(function RemoteComputeNodesCardBody(
  {
    client,
    gatewayOrigin,
    refreshKey,
    alwaysVisible,
    fleetOnly,
    pollingPaused,
    expectedClientVersion,
    onWorkspaceCreated,
  },
  ref,
) {
  const copy = useComputeNodesMessages();
  const workspaceCopy = useWorkerWorkspaceMessages();
  const fleetHostId = useId();
  const hostLabelId = (nodeId: string) =>
    `${fleetHostId}-${encodeHostLabel(nodeId)}`;
  const [supported, setSupported] = useState<boolean | null>(
    alwaysVisible || fleetOnly ? true : null,
  );
  const [nodes, setNodes] = useState<readonly WorkerGatewayNode[]>([]);
  const [workspaces, setWorkspaces] = useState<
    readonly PersonalWorkspaceRecord[]
  >([]);
  const [externalShellEnabled, setExternalShellEnabled] = useState<
    boolean | null
  >(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  type NodeAction = 'probe' | 'drain' | 'enable' | 'remove';
  const [busyActions, setBusyActions] = useState(
    () => new Map<string, NodeAction>(),
  );
  function markAction(nodeId: string, kind?: NodeAction) {
    setBusyActions((prev) => {
      const next = new Map(prev);
      if (kind) next.set(nodeId, kind);
      else next.delete(nodeId);
      return next;
    });
  }
  const [runnerActions, setRunnerActions] = useState(
    () => new Map<string, { pending?: 'enable' | 'drain'; error?: string }>(),
  );
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);

  // Dialog states
  const [pairingOpen, setPairingOpen] = useState(false);
  const [fromWizard, setFromWizard] = useState(false);
  const [bindNode, setBindNode] = useState<WorkerGatewayNode | null>(null);

  // Collapsible placement preview state
  const [placementOpen, setPlacementOpen] = useState(false);
  const [placementWorkspaceId, setPlacementWorkspaceId] = useState('');
  const [placementCapabilities, setPlacementCapabilities] = useState('');
  const [placementBusy, setPlacementBusy] = useState(false);
  const [placementUnsupported, setPlacementUnsupported] = useState(false);
  const [placementError, setPlacementError] = useState<string | null>(null);
  const [placementResult, setPlacementResult] =
    useState<PlacementPreviewResponse | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const foregroundRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const supportedRef = useRef(supported);
  supportedRef.current = supported;
  const mutationVersionRef = useRef(0);
  const diagnosticsLoadedRef = useRef(false);
  const clockRef = useRef<{
    perf: number;
    wall: number;
    now: number;
    debt: number;
  } | null>(null);
  const monotonicNow = useCallback(() => {
    const perf = performance.now();
    const wall = Date.now();
    if (!clockRef.current) {
      clockRef.current = { perf, wall, now: perf, debt: 0 };
      return perf;
    }
    const clock = clockRef.current;
    const perfAdvance = Math.max(0, perf - clock.perf);
    const wallDelta = wall - clock.wall;
    let wallAdvance = 0;
    if (wallDelta > perfAdvance) {
      const excess = wallDelta - perfAdvance;
      const absorbed = Math.min(clock.debt, excess);
      clock.debt -= absorbed;
      wallAdvance = excess - absorbed;
    } else if (wallDelta < perfAdvance) {
      clock.debt += perfAdvance - wallDelta;
    }
    clock.now += perfAdvance + wallAdvance;
    clock.perf = perf;
    clock.wall = wall;
    return clock.now;
  }, []);
  const reportExpiriesRef = useRef(new Map<string, number>());
  const getReportDeadline = useCallback(
    (node: WorkerGatewayNode) => {
      const expiries = reportExpiriesRef.current;
      let deadline = expiries.get(node.nodeId);
      if (deadline === undefined) {
        deadline = monotonicNow() + (node.fleet?.remainingMs ?? 30_000);
        expiries.set(node.nodeId, deadline);
      }
      return deadline;
    },
    [monotonicNow],
  );
  const pruneExpiredReports = useCallback(
    (list: readonly WorkerGatewayNode[]) => {
      const now = monotonicNow();
      let updated: WorkerGatewayNode[] | undefined;
      list.forEach((node, index) => {
        if (!node.fleet?.report) return;
        const deadline = reportExpiriesRef.current.get(node.nodeId);
        if (deadline !== undefined && deadline > now) return;
        updated ??= [...list];
        updated[index] = { ...node, fleet: { enabled: node.fleet.enabled } };
      });
      return updated ?? list;
    },
    [monotonicNow],
  );

  const timedRequest = useCallback(
    async <T,>(
      request: (signal: AbortSignal) => Promise<T>,
      parent?: AbortSignal,
    ) => {
      const deadline = new AbortController();
      const signal = parent
        ? composeSignals([parent, deadline.signal])
        : deadline.signal;
      try {
        return await withActionTimeout(request(signal), copy.errTimeout);
      } catch (failure) {
        deadline.abort();
        if (
          failure instanceof Error &&
          failure.message.startsWith(`${copy.errTimeout} after `)
        ) {
          throw new Error(copy.errTimeout);
        }
        throw failure;
      }
    },
    [copy.errTimeout],
  );

  const loadData = useCallback(
    async (background?: AbortController) => {
      if (background && foregroundRef.current) return;
      const started = monotonicNow();
      const mutationVersion = mutationVersionRef.current;
      const controller = background ?? new AbortController();
      if (!background) {
        abortRef.current?.abort();
        foregroundRef.current = controller;
      }
      abortRef.current = controller;
      if (!background) {
        setLoading(true);
        setError(null);
        setLoadError(null);
      }
      try {
        const nodeResult = await timedRequest(
          (signal) => client.listNodes({ signal }),
          controller.signal,
        );
        if (
          abortRef.current !== controller ||
          controller.signal.aborted ||
          mutationVersionRef.current !== mutationVersion
        )
          return;
        if (!nodeResult.supported) {
          if (background) {
            setError(null);
            setLoadError(copy.loadFailed);
            return;
          }
          setSupported(false);
          setNodes([]);
          setWorkspaces([]);
          setExternalShellEnabled(null);
          diagnosticsLoadedRef.current = false;
          reportExpiriesRef.current = new Map();
          return;
        }
        setSupported(true);
        const expiries = new Map<string, number>();
        for (const node of nodeResult.nodes) {
          if (node.fleet?.report) {
            expiries.set(
              node.nodeId,
              started + (node.fleet.remainingMs ?? 30_000),
            );
          }
        }
        reportExpiriesRef.current = expiries;
        setLoadError(null);
        setNodes(pruneExpiredReports(nodeResult.nodes));
        if (fleetOnly || (background && diagnosticsLoadedRef.current)) return;

        // Optional diagnostics can take longer than workspace discovery. Keep the
        // previous policy visible until the new one resolves so an unchanged
        // policy does not flicker the badge to unknown on reload.
        void client.getOpsPolicy?.().then(
          (policy) => {
            if (!controller.signal.aborted) {
              setExternalShellEnabled(policy?.externalShellEnabled ?? null);
            }
          },
          (error) => {
            // Expected failures resolve to null inside getOpsPolicy; anything
            // reaching here is unexpected and worth surfacing.
            console.warn('Failed to load worker gateway ops policy', error);
          },
        );
        const result = await timedRequest(
          (signal) => client.listWorkspaces(signal),
          controller.signal,
        ).catch(() => null);
        if (!controller.signal.aborted && result?.supported) {
          setWorkspaces(result.workspaces);
        }
        if (!controller.signal.aborted && result !== null) {
          diagnosticsLoadedRef.current = true;
        }
      } catch (failure) {
        if (
          abortRef.current !== controller ||
          controller.signal.aborted ||
          mutationVersionRef.current !== mutationVersion
        )
          return;
        const formatted = formatWorkerGatewayError(
          failure,
          copy,
          copy.loadFailed,
        );
        if (background) {
          setError(null);
          setLoadError(formatted);
          return;
        }
        if (isWorkerGatewayClientError(failure) && failure.isUnsupported) {
          setSupported(false);
          setNodes([]);
          diagnosticsLoadedRef.current = false;
          reportExpiriesRef.current = new Map();
          return;
        }
        const knownGatewayError =
          isWorkerGatewayClientError(failure) &&
          failure.code !== 'network_error' &&
          !failure.code.startsWith('http_');
        const transientFailure = !isWorkerGatewayClientError(failure);
        if (
          fleetOnly ||
          alwaysVisible ||
          supportedRef.current === true ||
          knownGatewayError ||
          transientFailure
        ) {
          setSupported(true);
          setLoadError(formatted);
        } else {
          setSupported(false);
        }
      } finally {
        if (!background) {
          if (foregroundRef.current === controller)
            foregroundRef.current = null;
          if (abortRef.current === controller && !controller.signal.aborted)
            setLoading(false);
        }
      }
    },
    [
      client,
      copy,
      alwaysVisible,
      fleetOnly,
      monotonicNow,
      pruneExpiredReports,
      timedRequest,
    ],
  );

  const refresh = useCallback(() => {
    setRunnerActions(
      (prev) => new Map([...prev].filter(([, action]) => action.pending)),
    );
    void loadData();
  }, [loadData]);

  useEffect(() => {
    refresh();
    return () => abortRef.current?.abort();
  }, [refresh, refreshKey]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const resumePending = useRef(false);
  const paused =
    loading ||
    busyActions.size > 0 ||
    [...runnerActions.values()].some((action) => action.pending);
  useEffect(() => {
    if (pollingPaused) {
      resumePending.current = true;
      return;
    }
    if (paused || supported !== true) return;
    let active: AbortController | null = null;
    const poll = () => {
      if (document.hidden || active) return;
      active = new AbortController();
      void loadData(active).finally(() => {
        active = null;
      });
    };
    if (resumePending.current) {
      resumePending.current = false;
      poll();
    }
    const timer = window.setInterval(poll, 10_000);
    document.addEventListener('visibilitychange', poll);
    return () => {
      active?.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [pollingPaused, paused, supported, loadData]);

  useEffect(() => {
    let next = Infinity;
    for (const node of nodes) {
      if (node.fleet?.report) {
        next = Math.min(next, getReportDeadline(node));
      }
    }
    if (!Number.isFinite(next)) return;
    let timer: number | undefined;
    const expire = () => {
      setNodes((current) => pruneExpiredReports(current));
    };
    const arm = (delay: number) => {
      timer = window.setTimeout(
        () => {
          const remaining = next - monotonicNow();
          if (remaining > 0) {
            arm(Math.max(1, Math.ceil(remaining)));
            return;
          }
          expire();
        },
        Math.max(0, Math.ceil(delay)),
      );
    };
    arm(next - monotonicNow());
    document.addEventListener('visibilitychange', expire);
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', expire);
    };
  }, [nodes, getReportDeadline, monotonicNow, pruneExpiredReports]);

  const handleConnected = useCallback(
    (node: WorkerGatewayNode) => {
      setPairingOpen(false);
      setBindNode(node);
      setFromWizard(true);
      void loadData();
      notifyPersonalWorkerCatalogRefresh();
    },
    [loadData],
  );

  const updateSingleNode = useCallback(
    (updated: WorkerGatewayNode, observedAt = monotonicNow()) => {
      if (updated.fleet?.report) {
        reportExpiriesRef.current.set(
          updated.nodeId,
          observedAt + (updated.fleet.remainingMs ?? 30_000),
        );
      } else {
        reportExpiriesRef.current.delete(updated.nodeId);
      }
      setNodes((prev) =>
        pruneExpiredReports(
          prev.map((item) => (item.nodeId === updated.nodeId ? updated : item)),
        ),
      );
      notifyPersonalWorkerCatalogRefresh();
    },
    [monotonicNow, pruneExpiredReports],
  );

  const handleProbe = async (nodeId: string) => {
    const started = monotonicNow();
    markAction(nodeId, 'probe');
    setError(null);
    setNotice(null);
    try {
      const updated = await timedRequest((signal) =>
        client.probeNode(nodeId, signal),
      );
      mutationVersionRef.current += 1;
      updateSingleNode(updated, started);
    } catch (failure) {
      if (isWorkerGatewayClientError(failure) && failure.isUnsupported) {
        setNotice(copy.nodeActionUnsupported(copy.probe));
      } else {
        setError(formatWorkerGatewayError(failure, copy));
      }
    } finally {
      markAction(nodeId);
    }
  };

  const handleToggleDrain = async (node: WorkerGatewayNode) => {
    const started = monotonicNow();
    const isDraining = node.draining === true;
    const actionKind = isDraining ? 'enable' : 'drain';
    markAction(node.nodeId, actionKind);
    setError(null);
    setNotice(null);
    try {
      const updated = await timedRequest((signal) =>
        isDraining
          ? client.enableNode(node.nodeId, signal)
          : client.drainNode(node.nodeId, signal),
      );
      mutationVersionRef.current += 1;
      updateSingleNode(updated, started);
    } catch (failure) {
      if (isWorkerGatewayClientError(failure) && failure.isUnsupported) {
        setNotice(
          copy.nodeActionUnsupported(isDraining ? copy.enable : copy.drain),
        );
      } else {
        setError(formatWorkerGatewayError(failure, copy));
      }
    } finally {
      markAction(node.nodeId);
    }
  };

  const handleToggleRunner = async ({ nodeId, fleet }: WorkerGatewayNode) => {
    if (!fleet) return;
    const change = fleet.enabled
      ? ({ enabled: false } as const)
      : fleet.report && fleet.revision
        ? ({ enabled: true, revision: fleet.revision } as const)
        : null;
    if (!change) return;
    setRunnerActions((prev) =>
      new Map(prev).set(nodeId, {
        pending: fleet.enabled ? 'drain' : 'enable',
      }),
    );
    setError(null);
    setNotice(null);
    let actionError: string | undefined;
    try {
      const { enabled } = await timedRequest((signal) =>
        client.setRunnerEnabled(nodeId, change, signal),
      );
      if (!mountedRef.current) return;
      mutationVersionRef.current += 1;
      setNodes((prev) =>
        prev.map((node) =>
          node.nodeId === nodeId && node.fleet
            ? { ...node, fleet: { ...node.fleet, enabled } }
            : node,
        ),
      );
      await loadData();
    } catch (failure) {
      actionError =
        isWorkerGatewayClientError(failure) && failure.isUnsupported
          ? copy.nodeActionUnsupported(
              fleet.enabled ? copy.drainRunner : copy.enableRunner,
            )
          : formatWorkerGatewayError(failure, copy);
    } finally {
      setRunnerActions((prev) => {
        const next = new Map(prev);
        if (actionError) next.set(nodeId, { error: actionError });
        else next.delete(nodeId);
        return next;
      });
    }
  };

  const handleRemove = async (nodeId: string) => {
    markAction(nodeId, 'remove');
    setError(null);
    setNotice(null);
    try {
      await timedRequest((signal) => client.removeNode(nodeId, signal));
      mutationVersionRef.current += 1;
      reportExpiriesRef.current.delete(nodeId);
      setNodes((prev) => prev.filter((item) => item.nodeId !== nodeId));
      setConfirmRemoveId((current) => (current === nodeId ? null : current));
      notifyPersonalWorkerCatalogRefresh();
    } catch (failure) {
      setError(formatWorkerGatewayError(failure, copy));
    } finally {
      markAction(nodeId);
    }
  };

  const handlePreviewPlacement = async () => {
    setPlacementBusy(true);
    setPlacementError(null);
    setPlacementUnsupported(false);
    const caps = placementCapabilities
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    try {
      const result = await client.previewPlacement({
        ...(placementWorkspaceId.trim()
          ? { workspaceId: placementWorkspaceId.trim() }
          : {}),
        ...(caps.length > 0 ? { requiredCapabilities: caps } : {}),
      });
      setPlacementResult(result);
    } catch (failure) {
      setPlacementResult(null);
      if (isWorkerGatewayClientError(failure) && failure.isUnsupported) {
        setPlacementUnsupported(true);
      } else {
        setPlacementError(formatWorkerGatewayError(failure, copy));
      }
    } finally {
      setPlacementBusy(false);
    }
  };

  if (supported !== true) {
    return null;
  }

  function renderFleet(node: WorkerGatewayNode) {
    const { fleet } = node;
    if (!fleet) return null;
    const { pending, error: runnerError } =
      runnerActions.get(node.nodeId) ?? {};
    const { resources, runner } = fleet.report ?? {};
    const describedBy = hostLabelId(node.nodeId);
    return (
      <div className="space-y-1 border-t border-border pt-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-foreground">
            {copy.runnerDesired(fleet.enabled)}
          </span>
          {copy.runnerReported[runner?.state ?? 'stale']}
          <Button
            type="button"
            size="sm"
            variant="outline"
            aria-describedby={describedBy}
            disabled={
              !!pending ||
              busyActions.has(node.nodeId) ||
              (!fleet.enabled && (!runner || !fleet.revision))
            }
            onClick={() => void handleToggleRunner(node)}
          >
            {pending === 'drain'
              ? copy.drainingAction
              : pending === 'enable'
                ? copy.enablingAction
                : fleet.enabled
                  ? copy.drainRunner
                  : copy.enableRunner}
          </Button>
        </div>
        {runnerError && <CardAlert>{runnerError}</CardAlert>}
        {runner && resources && (
          <>
            <p>{[runner.repo, runner.poolId, ...runner.labels].join(' · ')}</p>
            <FleetResources hosts={[node]} />
            <FleetActivity
              fleet={fleet}
              deadline={getReportDeadline(node)}
              clock={monotonicNow}
            />
          </>
        )}
      </div>
    );
  }

  const hosts = nodes.filter((node) => node.fleet && node.status !== 'REVOKED');
  const alert = error ?? loadError;
  const summary = hosts.length > 0 && <FleetResources hosts={hosts} summary />;
  if (fleetOnly) {
    if (!hosts.length && !error && !loadError && !loading) return null;
    return (
      <div ref={ref}>
        <Card size="sm">
          <CardHeader className="flex items-center justify-between">
            <CardTitle>{copy.fleetTitle}</CardTitle>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={loading}
              onClick={refresh}
            >
              {loading ? copy.refreshing : copy.refresh}
            </Button>
          </CardHeader>
          <CardContent className="space-y-3">
            {alert && <CardAlert>{alert}</CardAlert>}
            {summary}
            {hosts.map((node) => {
              const { versionLabel, outdated, tooltip, outdatedNotice } =
                describeWorkerNodeVersion(
                  node,
                  expectedClientVersion,
                  workspaceCopy,
                );
              return (
                <div key={node.nodeId} className="space-y-1">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <p
                      id={hostLabelId(node.nodeId)}
                      className="text-sm break-all"
                    >
                      {node.displayName} · {node.nodeId}
                    </p>
                    {versionLabel && (
                      <span
                        data-testid={`compute-node-version-${node.nodeId}`}
                        title={tooltip}
                        className="max-w-full text-xs font-mono tabular-nums text-muted-foreground [overflow-wrap:anywhere]"
                      >
                        <bdi dir="ltr">{versionLabel}</bdi>
                      </span>
                    )}
                    {outdated && (
                      <Badge
                        variant="outline"
                        data-testid={`compute-node-outdated-${node.nodeId}`}
                        title={tooltip}
                        className="max-w-full border-[color-mix(in_srgb,var(--warning-color)_45%,var(--border))] text-[var(--warning-color)]"
                      >
                        {workspaceCopy.versionOutdatedBadge}
                      </Badge>
                    )}
                  </div>
                  {outdatedNotice && (
                    <p
                      data-testid={`compute-node-outdated-hint-${node.nodeId}`}
                      className="text-xs text-muted-foreground [overflow-wrap:anywhere]"
                    >
                      {outdatedNotice}
                    </p>
                  )}
                  {renderFleet(node)}
                </div>
              );
            })}
          </CardContent>
        </Card>
      </div>
    );
  }

  const onlineCount = nodes.filter(
    (node) => resolveNodeDisplayState(node) === 'ONLINE',
  ).length;
  const drainingCount = nodes.filter(
    (node) => resolveNodeDisplayState(node) === 'DRAINING',
  ).length;

  return (
    <div
      ref={ref}
      data-remote-compute-nodes="true"
      data-testid="remote-compute-nodes-card"
      className="mt-3"
    >
      <Card size="sm" className="border-border bg-card text-card-foreground">
        <CardHeader className="flex flex-col gap-2 pb-2 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 space-y-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <CardTitle className="text-sm font-semibold">
                {copy.title}
              </CardTitle>
              {nodes.length > 0 && (
                <span className="text-xs text-muted-foreground tabular-nums">
                  {copy.summaryCounts(onlineCount, nodes.length, drainingCount)}
                </span>
              )}
            </div>
            <CardDescription className="text-xs text-muted-foreground">
              {copy.subtitle}
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={loading}
              onClick={refresh}
            >
              {loading ? copy.refreshing : copy.refresh}
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={() => setPairingOpen(true)}
            >
              {copy.pairDevice}
            </Button>
          </div>
        </CardHeader>

        <CardContent className="space-y-3 pt-0">
          {alert && <CardAlert>{alert}</CardAlert>}

          {notice && (
            <p
              role="status"
              data-testid="compute-nodes-notice"
              className="rounded-md border border-border bg-muted/50 px-2.5 py-1.5 text-xs text-muted-foreground"
            >
              {notice}
            </p>
          )}

          {summary}
          {loading && nodes.length === 0 ? (
            <p className="text-xs text-muted-foreground">{copy.loading}</p>
          ) : nodes.length === 0 ? (
            <p className="text-xs text-muted-foreground">{copy.empty}</p>
          ) : (
            <div className="divide-y divide-border rounded-md border border-border">
              {nodes.map((node) => {
                const state = resolveNodeDisplayState(node);
                const action = busyActions.get(node.nodeId);
                const isBusy =
                  !!action || !!runnerActions.get(node.nodeId)?.pending;
                const isRevoked = state === 'REVOKED';
                const canBind = state === 'ONLINE';
                const isConfirmingRemove = confirmRemoveId === node.nodeId;
                const capacityParts = buildCapacityParts(node, copy);
                const effectiveMode = resolveEffectiveNodeWorkspaceMode(
                  node.capabilities,
                  externalShellEnabled,
                );
                const { versionLabel, outdated, tooltip, outdatedNotice } =
                  describeWorkerNodeVersion(
                    node,
                    expectedClientVersion,
                    workspaceCopy,
                    isRevoked,
                  );

                return (
                  <div
                    key={node.nodeId}
                    data-testid={`compute-node-row-${node.nodeId}`}
                    className="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-start sm:justify-between"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div
                        id={hostLabelId(node.nodeId)}
                        className="flex flex-wrap items-center gap-1.5"
                      >
                        <span className="max-w-full truncate text-xs font-medium text-foreground">
                          {node.displayName}
                        </span>
                        <code className="max-w-full truncate rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                          {node.nodeId}
                        </code>
                        <Badge variant={nodeBadgeVariant(state)}>
                          {nodeStateLabel(state, copy)}
                        </Badge>
                        {renderEffectiveExecutionBadge(
                          effectiveMode,
                          copy,
                          'data-node-execution-mode',
                        )}
                        {(node.platform || versionLabel) && (
                          <span className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-1 text-xs text-muted-foreground">
                            {node.platform && <span>{node.platform}</span>}
                            {node.platform && versionLabel && (
                              <span aria-hidden="true">·</span>
                            )}
                            {versionLabel && (
                              <span
                                data-testid={`compute-node-version-${node.nodeId}`}
                                title={tooltip}
                                className="max-w-full font-mono tabular-nums [overflow-wrap:anywhere]"
                              >
                                <bdi dir="ltr">{versionLabel}</bdi>
                              </span>
                            )}
                          </span>
                        )}
                        {outdated && (
                          <Badge
                            variant="outline"
                            data-testid={`compute-node-outdated-${node.nodeId}`}
                            title={tooltip}
                            className="max-w-full border-[color-mix(in_srgb,var(--warning-color)_45%,var(--border))] text-[var(--warning-color)]"
                          >
                            {workspaceCopy.versionOutdatedBadge}
                          </Badge>
                        )}
                      </div>

                      {outdatedNotice && (
                        <p
                          data-testid={`compute-node-outdated-hint-${node.nodeId}`}
                          className="text-xs text-muted-foreground [overflow-wrap:anywhere]"
                        >
                          {outdatedNotice}
                        </p>
                      )}

                      {capacityParts.length > 0 ? (
                        <div
                          data-testid={`compute-node-capacity-${node.nodeId}`}
                          className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground tabular-nums"
                        >
                          {capacityParts.map((part, idx) => (
                            <span key={part}>
                              {idx > 0 ? `· ${part}` : part}
                            </span>
                          ))}
                        </div>
                      ) : node.allowedRoots.length > 0 ? (
                        <p className="break-all text-xs text-muted-foreground">
                          {copy.allowedRootsLabel(node.allowedRoots)}
                        </p>
                      ) : !isRevoked && node.fleet?.report ? null : (
                        <p className="text-xs text-muted-foreground">
                          {copy.noCapacityReported}
                        </p>
                      )}

                      {capacityParts.length > 0 &&
                        node.allowedRoots.length > 0 && (
                          <p className="break-all text-xs text-muted-foreground">
                            {copy.allowedRootsLabel(node.allowedRoots)}
                          </p>
                        )}

                      {!isRevoked && renderFleet(node)}

                      {(effectiveMode === 'files-only-server-disabled' ||
                        effectiveMode === 'files-only-node-disabled') && (
                        <p
                          data-testid={`compute-node-shell-cap-note-${node.nodeId}`}
                          className="text-xs text-muted-foreground [overflow-wrap:anywhere]"
                        >
                          {effectiveMode === 'files-only-server-disabled'
                            ? copy.effectiveModeServerDisabledInline
                            : copy.effectiveModeNodeDisabledHint}
                        </p>
                      )}
                    </div>

                    {!isRevoked && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={isBusy}
                          onClick={() => void handleProbe(node.nodeId)}
                        >
                          {action === 'probe' ? copy.probing : copy.probe}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={isBusy}
                          data-testid="worker-toggle-drain"
                          onClick={() => void handleToggleDrain(node)}
                        >
                          {action === 'drain'
                            ? copy.drainingAction
                            : action === 'enable'
                              ? copy.enablingAction
                              : node.draining
                                ? copy.enable
                                : copy.drain}
                        </Button>
                        {canBind && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={isBusy}
                            onClick={() => setBindNode(node)}
                          >
                            {copy.bindWorkspace}
                          </Button>
                        )}
                        {isConfirmingRemove ? (
                          <>
                            <Button
                              type="button"
                              size="sm"
                              variant="destructive"
                              disabled={isBusy}
                              onClick={() => void handleRemove(node.nodeId)}
                            >
                              {copy.confirmRemove}
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              disabled={isBusy}
                              onClick={() => setConfirmRemoveId(null)}
                            >
                              {copy.cancel}
                            </Button>
                          </>
                        ) : (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={isBusy}
                            onClick={() => setConfirmRemoveId(node.nodeId)}
                          >
                            {copy.remove}
                          </Button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {workspaces.length > 0 && (
            <div
              data-testid="bound-external-workspaces"
              className="space-y-1.5"
            >
              <div className="text-xs font-medium text-foreground">
                {copy.workspacesTitle(workspaces.length)}
              </div>
              <div className="divide-y divide-border rounded-md border border-border">
                {workspaces.map((ws) => {
                  const wsNode = nodes.find((n) => n.nodeId === ws.nodeId);
                  const wsMode = resolveEffectiveNodeWorkspaceMode(
                    wsNode?.capabilities,
                    externalShellEnabled,
                    ws.isolationClass,
                  );
                  return (
                    <div
                      key={ws.workspaceId}
                      className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 text-xs"
                    >
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span className="font-medium text-foreground">
                          {ws.displayName}
                        </span>
                        <code className="rounded bg-muted px-1 py-0.5 font-mono text-muted-foreground">
                          {ws.nodeId}
                        </code>
                        <Badge variant="outline">
                          {ws.isolationClass === 'workspace'
                            ? copy.workspaceIsolationWorkspace
                            : copy.workspaceIsolationSession}
                        </Badge>
                        {renderEffectiveExecutionBadge(
                          wsMode,
                          copy,
                          'data-bound-workspace-execution-mode',
                        )}
                      </div>
                      <span className="min-w-0 break-all font-mono text-muted-foreground">
                        {ws.canonicalRoot}
                      </span>
                      {wsMode === 'files-only-workspace-isolation' && (
                        <p className="basis-full text-muted-foreground">
                          {copy.effectiveModeWorkspaceIsolationHint}
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          <Collapsible open={placementOpen} onOpenChange={setPlacementOpen}>
            <CollapsibleTrigger asChild>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="placement-preview-toggle"
                className="h-7 gap-1 px-2 text-xs text-muted-foreground"
              >
                {placementOpen ? (
                  <ChevronDownIcon className="size-3.5" />
                ) : (
                  <ChevronRightIcon className="size-3.5" />
                )}
                <span>{copy.placementTitle}</span>
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent
              data-testid="placement-preview-panel"
              className="mt-2 space-y-2.5 rounded-md border border-border p-2.5"
            >
              <p className="text-xs text-muted-foreground">
                {copy.placementDescription}
              </p>
              <div className="flex flex-col gap-1.5 sm:flex-row sm:flex-wrap sm:items-center">
                <Input
                  value={placementWorkspaceId}
                  onChange={(event) =>
                    setPlacementWorkspaceId(event.target.value)
                  }
                  placeholder={copy.placementWorkspacePlaceholder}
                  aria-label={copy.placementWorkspacePlaceholder}
                  className="h-8 min-w-0 flex-1 text-xs sm:max-w-xs"
                />
                <Input
                  value={placementCapabilities}
                  onChange={(event) =>
                    setPlacementCapabilities(event.target.value)
                  }
                  placeholder={copy.placementCapabilitiesPlaceholder}
                  aria-label={copy.placementCapabilitiesPlaceholder}
                  className="h-8 min-w-0 flex-1 text-xs sm:max-w-xs"
                />
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={placementBusy}
                  onClick={() => void handlePreviewPlacement()}
                >
                  {placementBusy
                    ? copy.placementPreviewing
                    : copy.placementPreviewButton}
                </Button>
              </div>

              {placementUnsupported && (
                <p
                  role="status"
                  data-testid="placement-preview-unsupported"
                  className="rounded border border-border bg-muted/50 px-2.5 py-1.5 text-xs text-muted-foreground"
                >
                  {copy.placementUnsupported}
                </p>
              )}

              {placementError && (
                <p
                  role="alert"
                  className="rounded border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
                >
                  {placementError}
                </p>
              )}

              {placementResult && (
                <div
                  data-testid="placement-preview-result"
                  className="space-y-1.5 rounded border border-border bg-muted/30 p-2.5 text-xs"
                >
                  <div className="font-medium text-foreground">
                    {placementResult.selectedNodeId
                      ? copy.placementSelected(placementResult.selectedNodeId)
                      : copy.placementNoSelection}
                  </div>
                  {placementResult.candidates.length === 0 ? (
                    <p className="text-muted-foreground">
                      {copy.placementEmptyCandidates}
                    </p>
                  ) : (
                    <div className="space-y-1 text-muted-foreground">
                      {placementResult.candidates.map((candidate) => {
                        const eligible = isCandidateEligible(candidate);
                        const metrics = buildCandidateMetrics(candidate, copy);
                        const isSelected =
                          placementResult.selectedNodeId === candidate.nodeId;
                        return (
                          <div
                            key={candidate.nodeId}
                            data-testid={`placement-candidate-${candidate.nodeId}`}
                            className="flex flex-wrap items-center justify-between gap-2 rounded bg-background/60 px-2 py-1"
                          >
                            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                              <code className="font-mono text-foreground">
                                {candidate.nodeId}
                              </code>
                              {candidate.displayName && (
                                <span className="truncate">
                                  {candidate.displayName}
                                </span>
                              )}
                              {isSelected && (
                                <Badge variant="default">
                                  {copy.placementSelectedTag}
                                </Badge>
                              )}
                              {metrics.length > 0 && (
                                <span className="tabular-nums">
                                  {metrics.join(' · ')}
                                </span>
                              )}
                            </div>
                            <span
                              className={
                                eligible
                                  ? 'font-medium text-foreground tabular-nums'
                                  : 'text-destructive'
                              }
                            >
                              {eligible
                                ? copy.placementScore(candidate.score ?? 0)
                                : copy.placementIneligible(
                                    candidate.ineligibleReason ?? 'unavailable',
                                  )}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </CollapsibleContent>
          </Collapsible>
        </CardContent>
      </Card>

      {pairingOpen && (
        <WorkerPairingDialog
          key={gatewayOrigin}
          open
          onOpenChange={setPairingOpen}
          client={client}
          gatewayOrigin={gatewayOrigin}
          onPairingChanged={() => {
            void loadData();
            notifyPersonalWorkerCatalogRefresh();
          }}
          onConnected={handleConnected}
        />
      )}

      <WorkerWorkspaceBindDialog
        open={bindNode !== null}
        onOpenChange={(next) => {
          if (!next) {
            setBindNode(null);
            setFromWizard(false);
          }
        }}
        fromWizard={fromWizard}
        externalShellEnabled={externalShellEnabled}
        node={bindNode}
        client={client}
        onWorkspaceCreated={(workspace) => {
          setWorkspaces((prev) => [
            workspace,
            ...prev.filter(
              (item) => item.workspaceId !== workspace.workspaceId,
            ),
          ]);
          onWorkspaceCreated?.(workspace);
        }}
      />
    </div>
  );
});
