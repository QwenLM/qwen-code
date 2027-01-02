/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as React from 'react';
import { useEffect, useId, useMemo, useRef } from 'react';
import {
  ArrowRightIcon,
  LaptopIcon,
  CheckIcon,
  RefreshCwIcon,
  ServerIcon,
} from 'lucide-react';
import { cn } from '../../../lib/utils';
import { Badge } from '../../ui/badge';
import { Button } from '../../ui/button';
import { Field, FieldLabel } from '../../ui/field';
import {
  formatPersonalWorkerNodeStateLabel,
  formatWorkerPlatform,
  formatWorkerVersionLabel,
  isPersonalWorkerNodeOnline,
  resolvePersonalWorkerNodeState,
  sortPersonalWorkerNodes,
  type PersonalWorkerNodeState,
} from './personal-worker-workspace-meta';
import type { WorkerGatewayNode } from './worker-gateway-client';
import { WorkerResourceSummary } from './PersonalWorkerResources';
import { useWorkerWorkspaceMessages } from './worker-workspace-messages';

export type WorkspaceExecutionTarget = 'local' | 'remote-worker';

export interface WorkspaceExecutionTargetSectionProps
  extends React.HTMLAttributes<HTMLDivElement> {
  readonly target: WorkspaceExecutionTarget;
  readonly onTargetChange: (target: WorkspaceExecutionTarget) => void;
  readonly nodes: readonly WorkerGatewayNode[];
  readonly loading?: boolean;
  readonly error?: string | null;
  readonly selectedNodeId: string;
  readonly onSelectedNodeIdChange: (nodeId: string) => void;
  readonly onRefreshNodes?: () => void;
  readonly onContinueRemoteBind?: (node: WorkerGatewayNode) => void;
  readonly onCancel?: () => void;
  readonly remoteContent?: React.ReactNode;
  readonly disabled?: boolean;
}

function stateBadgeVariant(
  state: PersonalWorkerNodeState,
): 'default' | 'secondary' | 'destructive' | 'outline' {
  switch (state) {
    case 'ONLINE':
      return 'default';
    case 'DRAINING':
      return 'secondary';
    case 'UNKNOWN':
      return 'outline';
    case 'OFFLINE':
      return 'destructive';
    default:
      return 'outline';
  }
}

export const WorkspaceExecutionTargetSection = React.forwardRef<
  HTMLDivElement,
  WorkspaceExecutionTargetSectionProps
>(function WorkspaceExecutionTargetSection(
  {
    target,
    onTargetChange,
    nodes,
    loading = false,
    error = null,
    selectedNodeId,
    onSelectedNodeIdChange,
    onRefreshNodes,
    onContinueRemoteBind,
    onCancel,
    remoteContent,
    disabled = false,
    className,
    ...rest
  },
  ref,
) {
  const copy = useWorkerWorkspaceMessages();
  const labelId = useId();
  const nodeGroupLabelId = useId();
  const localRadioRef = useRef<HTMLButtonElement | null>(null);
  const remoteRadioRef = useRef<HTMLButtonElement | null>(null);
  const nodeButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  const sortedNodes = useMemo(() => sortPersonalWorkerNodes(nodes), [nodes]);
  const onlineNodes = useMemo(
    () => sortedNodes.filter((node) => isPersonalWorkerNodeOnline(node)),
    [sortedNodes],
  );
  // Never move an open directory form to another worker on a status update.
  const selectedOnlineNode =
    onlineNodes.find((node) => node.nodeId === selectedNodeId) ??
    (remoteContent && selectedNodeId ? undefined : onlineNodes[0]);

  useEffect(() => {
    if (
      !disabled &&
      target === 'remote-worker' &&
      selectedOnlineNode &&
      selectedOnlineNode.nodeId !== selectedNodeId
    ) {
      onSelectedNodeIdChange(selectedOnlineNode.nodeId);
    }
  }, [
    disabled,
    target,
    selectedOnlineNode,
    selectedNodeId,
    onSelectedNodeIdChange,
  ]);

  const handleTargetKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    let nextTarget: WorkspaceExecutionTarget | null = null;
    if (
      event.key === 'ArrowRight' ||
      event.key === 'ArrowLeft' ||
      event.key === 'ArrowDown' ||
      event.key === 'ArrowUp'
    ) {
      nextTarget = target === 'local' ? 'remote-worker' : 'local';
    } else if (event.key === 'Home') {
      nextTarget = 'local';
    } else if (event.key === 'End') {
      nextTarget = 'remote-worker';
    }
    if (!nextTarget) return;
    event.preventDefault();
    onTargetChange(nextTarget);
    const nextEl =
      nextTarget === 'local' ? localRadioRef.current : remoteRadioRef.current;
    nextEl?.focus();
  };

  const handleNodeListKeyDown = (
    event: React.KeyboardEvent<HTMLDivElement>,
  ) => {
    if (disabled || onlineNodes.length <= 1) return;
    const currentIndex = onlineNodes.findIndex(
      (node) => node.nodeId === selectedOnlineNode?.nodeId,
    );
    let nextIndex = -1;
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
      nextIndex =
        currentIndex < 0 ? 0 : (currentIndex + 1) % onlineNodes.length;
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
      nextIndex =
        currentIndex < 0
          ? onlineNodes.length - 1
          : (currentIndex - 1 + onlineNodes.length) % onlineNodes.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = onlineNodes.length - 1;
    }
    if (nextIndex < 0) return;
    event.preventDefault();
    const nextNode = onlineNodes[nextIndex];
    if (nextNode) {
      onSelectedNodeIdChange(nextNode.nodeId);
      nodeButtonRefs.current.get(nextNode.nodeId)?.focus();
    }
  };

  return (
    <div
      ref={ref}
      className={cn('min-w-0 space-y-2', className)}
      data-testid="workspace-execution-target"
      {...rest}
    >
      <Field className="min-w-0">
        <FieldLabel id={labelId}>{copy.executionLocationLabel}</FieldLabel>
        <div
          role="radiogroup"
          aria-labelledby={labelId}
          className="flex min-w-0 flex-wrap gap-2"
          onKeyDown={handleTargetKeyDown}
        >
          <button
            ref={localRadioRef}
            type="button"
            role="radio"
            aria-checked={target === 'local'}
            tabIndex={target === 'local' ? 0 : -1}
            disabled={disabled}
            data-testid="workspace-target-local"
            onClick={() => onTargetChange('local')}
            className={cn(
              'flex min-w-0 grow basis-48 flex-col items-start gap-0.5 rounded-lg border px-2.5 py-2 text-start transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              target === 'local'
                ? 'border-primary bg-primary/5 text-foreground'
                : 'border-border bg-background text-muted-foreground hover:bg-muted/50 hover:text-foreground',
              disabled && 'cursor-not-allowed opacity-50',
            )}
          >
            <span className="flex w-full min-w-0 items-center gap-2 text-sm font-medium text-foreground">
              <LaptopIcon className="size-4 shrink-0" aria-hidden="true" />
              <span className="min-w-0 truncate">{copy.localTargetTitle}</span>
              {target === 'local' && (
                <CheckIcon
                  className="ms-auto size-4 shrink-0 text-primary"
                  aria-hidden="true"
                />
              )}
            </span>
            <span className="w-full text-xs text-muted-foreground">
              {copy.localTargetDescription}
            </span>
          </button>

          <button
            ref={remoteRadioRef}
            type="button"
            role="radio"
            aria-checked={target === 'remote-worker'}
            tabIndex={target === 'remote-worker' ? 0 : -1}
            disabled={disabled}
            data-testid="workspace-target-remote-worker"
            onClick={() => onTargetChange('remote-worker')}
            className={cn(
              'flex min-w-0 grow basis-64 flex-col items-start gap-0.5 rounded-lg border px-2.5 py-2 text-start transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              target === 'remote-worker'
                ? 'border-primary bg-primary/5 text-foreground'
                : 'border-border bg-background text-muted-foreground hover:bg-muted/50 hover:text-foreground',
              disabled && 'cursor-not-allowed opacity-50',
            )}
          >
            <span className="flex w-full min-w-0 items-center justify-between gap-2 text-sm font-medium text-foreground">
              <span className="flex min-w-0 flex-1 items-center gap-2">
                <ServerIcon
                  className="size-4 shrink-0 text-[var(--agent-blue-500)]"
                  aria-hidden="true"
                />
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  {copy.remoteTargetTitle}
                </span>
                {target === 'remote-worker' && (
                  <CheckIcon
                    className="ms-auto size-4 shrink-0 text-primary"
                    aria-hidden="true"
                  />
                )}
              </span>
              <Badge
                variant={onlineNodes.length > 0 ? 'default' : 'secondary'}
                className="shrink-0"
                data-testid="workspace-target-remote-online-count"
              >
                {copy.onlineCount(onlineNodes.length)}
              </Badge>
            </span>
            <span className="w-full text-xs text-muted-foreground">
              {copy.remoteTargetDescription}
            </span>
          </button>
        </div>
      </Field>

      {error && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <p role="status" className="min-w-0 flex-1">
            {copy.nodeLookupFailed}
          </p>
          {onRefreshNodes && target === 'local' && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="shrink-0"
              disabled={disabled || loading}
              onClick={onRefreshNodes}
              data-testid="workspace-remote-error-refresh"
            >
              <RefreshCwIcon
                className={cn('me-1.5 size-3.5', loading && 'animate-spin')}
                aria-hidden="true"
              />
              {loading ? copy.refreshingNodes : copy.refreshNodes}
            </Button>
          )}
        </div>
      )}

      {target === 'remote-worker' && (
        <div
          className="min-w-0 space-y-2"
          data-testid="workspace-remote-worker-picker"
        >
          <div className="flex min-w-0 items-center justify-between gap-2">
            <span
              id={nodeGroupLabelId}
              className="min-w-0 truncate text-xs font-medium text-muted-foreground"
            >
              {copy.chooseNodeLabel}
            </span>
            {onRefreshNodes && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="shrink-0"
                disabled={disabled || loading}
                onClick={onRefreshNodes}
                data-testid="workspace-remote-nodes-refresh"
              >
                <RefreshCwIcon
                  className={cn('me-1.5 size-3.5', loading && 'animate-spin')}
                  aria-hidden="true"
                />
                {loading ? copy.refreshingNodes : copy.refreshNodes}
              </Button>
            )}
          </div>

          <div
            role="radiogroup"
            aria-labelledby={nodeGroupLabelId}
            className="flex max-h-52 min-w-0 flex-col gap-1.5 overflow-y-auto"
            onKeyDown={handleNodeListKeyDown}
          >
            {sortedNodes.map((node) => {
              const state = resolvePersonalWorkerNodeState(node);
              const online = state === 'ONLINE';
              const isSelected =
                (selectedOnlineNode?.nodeId ?? selectedNodeId) === node.nodeId;
              const nodeName = node.displayName?.trim() || node.nodeId;
              const firstRoot = node.allowedRoots[0];
              const extraRootCount = Math.max(0, node.allowedRoots.length - 1);

              return (
                <button
                  key={node.nodeId}
                  ref={(el) => {
                    if (el) {
                      nodeButtonRefs.current.set(node.nodeId, el);
                    } else {
                      nodeButtonRefs.current.delete(node.nodeId);
                    }
                  }}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  tabIndex={
                    node === (selectedOnlineNode ?? onlineNodes[0]) ? 0 : -1
                  }
                  disabled={disabled || !online}
                  data-testid="workspace-remote-node-option"
                  data-node-id={node.nodeId}
                  data-node-state={state}
                  onClick={() => {
                    if (online) onSelectedNodeIdChange(node.nodeId);
                  }}
                  className={cn(
                    'flex w-full min-w-0 shrink-0 flex-col gap-0.5 rounded-lg border px-2.5 py-1.5 text-start transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
                    isSelected
                      ? 'border-primary bg-primary/5'
                      : 'border-border bg-background hover:bg-muted/40',
                    (!online || disabled) &&
                      'cursor-not-allowed opacity-60 hover:bg-background',
                  )}
                >
                  <div className="flex w-full min-w-0 flex-wrap items-center justify-between gap-2">
                    <span className="flex min-w-0 flex-auto items-center gap-2 text-sm font-medium text-foreground">
                      <span
                        className={cn(
                          'flex size-4 shrink-0 items-center justify-center rounded-full border',
                          isSelected
                            ? 'border-primary bg-primary text-primary-foreground'
                            : 'border-muted-foreground/50',
                        )}
                        aria-hidden="true"
                      >
                        {isSelected && <CheckIcon className="size-3" />}
                      </span>
                      <ServerIcon
                        className="size-3.5 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                      <span className="min-w-0 truncate">{nodeName}</span>
                    </span>
                    <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
                      {node.platform && (
                        <Badge variant="outline" className="max-w-24 truncate">
                          {formatWorkerPlatform(node.platform)}
                        </Badge>
                      )}
                      {(() => {
                        const versionLabel = formatWorkerVersionLabel(
                          node.clientVersion,
                        );
                        return versionLabel ? (
                          <Badge
                            variant="outline"
                            title={versionLabel}
                            className="h-auto min-h-5 max-w-full whitespace-normal font-mono tabular-nums [overflow-wrap:anywhere]"
                            data-testid={`workspace-remote-node-version-${node.nodeId}`}
                          >
                            <bdi dir="ltr">{versionLabel}</bdi>
                          </Badge>
                        ) : null;
                      })()}
                      <Badge variant={stateBadgeVariant(state)}>
                        {formatPersonalWorkerNodeStateLabel(state, copy)}
                      </Badge>
                    </div>
                  </div>
                  {node.resources && (
                    <WorkerResourceSummary
                      node={node}
                      showRoot={!isSelected || !remoteContent}
                    />
                  )}
                  {firstRoot && (
                    <span className="block w-full truncate font-mono text-xs text-muted-foreground">
                      {firstRoot}
                      {extraRootCount > 0
                        ? ` (${copy.moreAllowedRoots(extraRootCount)})`
                        : ''}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {!error && onlineNodes.length === 0 && (
            <p
              role="status"
              className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
              data-testid="workspace-remote-no-online-nodes"
            >
              {copy.noOnlineNodesNotice}
            </p>
          )}

          {remoteContent}

          {(onContinueRemoteBind || onCancel) && (
            <div className="flex min-w-0 flex-col-reverse gap-2 pt-1 sm:flex-row sm:justify-end">
              {onCancel && (
                <Button
                  type="button"
                  variant="outline"
                  className="shrink-0"
                  onClick={onCancel}
                  disabled={disabled}
                >
                  {copy.cancel}
                </Button>
              )}
              {onContinueRemoteBind && (
                <Button
                  type="button"
                  className="min-w-0 max-w-full shrink"
                  disabled={disabled || !selectedOnlineNode}
                  data-testid="workspace-remote-continue-bind"
                  onClick={() => {
                    if (selectedOnlineNode) {
                      onContinueRemoteBind(selectedOnlineNode);
                    }
                  }}
                >
                  <span className="min-w-0 truncate">
                    {selectedOnlineNode
                      ? copy.continueOnNode(
                          selectedOnlineNode.displayName?.trim() ||
                            selectedOnlineNode.nodeId,
                        )
                      : copy.bindRemoteDirectoryAction}
                  </span>
                  <ArrowRightIcon
                    className="ms-1.5 size-4 shrink-0"
                    aria-hidden="true"
                  />
                </Button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
});

export type RemoteWorkerGatewayHintProps =
  React.HTMLAttributes<HTMLParagraphElement>;

export const RemoteWorkerGatewayHint = React.forwardRef<
  HTMLParagraphElement,
  RemoteWorkerGatewayHintProps
>(function RemoteWorkerGatewayHint({ className, ...rest }, ref) {
  const copy = useWorkerWorkspaceMessages();
  return (
    <p
      ref={ref}
      className={cn('text-xs text-muted-foreground', className)}
      data-testid="workspace-remote-gateway-hint"
      {...rest}
    >
      {copy.gatewayPairHint}
    </p>
  );
});
