/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { WorkerDirectorySpace } from './PersonalWorkerResources';
import { Button } from '../../ui/button';
import { Input } from '../../ui/input';
import { Label } from '../../ui/label';
import {
  formatWorkerGatewayError,
  useComputeNodesMessages,
} from './compute-nodes-messages';
import {
  isWorkerGatewayClientError,
  type DirectoryListEntry,
  type DirectoryListResult,
  type DirectoryProbeResult,
  type WorkerGatewayNode,
  type WorkspaceIsolationClass,
} from './worker-gateway-client';

export interface PersonalWorkerDirectoryClient {
  listDirectory(
    nodeId: string,
    path: string,
    signal?: AbortSignal,
  ): Promise<DirectoryListResult>;
  probeDirectory(
    nodeId: string,
    path: string,
    signal?: AbortSignal,
  ): Promise<DirectoryProbeResult>;
}

export interface PersonalWorkerDirectoryBrowserProps {
  readonly node: WorkerGatewayNode;
  readonly client: PersonalWorkerDirectoryClient;
  readonly path: string;
  readonly onPathChange: (nextPath: string) => void;
  readonly isolationClass: WorkspaceIsolationClass;
  readonly onIsolationClassChange: (next: WorkspaceIsolationClass) => void;
  readonly onBrowsingChange?: (busy: boolean) => void;
  readonly probeError?: string;
  readonly onProbeErrorChange: (error?: string) => void;
  readonly disabled?: boolean;
}

export function directoryProbeReason(result: DirectoryProbeResult) {
  if ((result.canonicalPath?.length ?? 0) > 1024) return 'path_too_long';
  if (
    result.exists &&
    result.isDirectory &&
    result.allowed &&
    result.canonicalPath?.trim()
  )
    return undefined;
  return (
    result.reason ||
    (!result.exists
      ? 'not_found'
      : !result.isDirectory
        ? 'not_a_directory'
        : 'local_policy_denied')
  );
}

function isPathWithinRoot(path: string, root: string): boolean {
  const norm = (value: string) => {
    const stripped = value.replace(/\\/g, '/').replace(/\/+$/, '');
    return /^[A-Za-z]:$/.test(stripped) ? `${stripped}/` : stripped || '/';
  };
  const normalizedRoot = norm(root);
  const normalizedPath = norm(path);
  const caseInsensitive = /^[A-Za-z]:\//.test(normalizedRoot);
  const left = caseInsensitive ? normalizedPath.toLowerCase() : normalizedPath;
  const right = caseInsensitive ? normalizedRoot.toLowerCase() : normalizedRoot;
  const prefix =
    right === '/' ? '/' : right.endsWith('/') ? right : `${right}/`;
  return left === right || left.startsWith(prefix);
}

interface BreadcrumbEntry {
  readonly label: string;
  readonly path: string;
}

export function pathBasename(rawPath: string): string {
  const trimmed = rawPath.replace(/[\\/]+$/, '');
  if (!trimmed) return rawPath;
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? trimmed;
}

function buildInitialTrail(
  rawPath: string,
  roots: readonly string[],
): BreadcrumbEntry[] {
  const norm = (value: string) => {
    const stripped = value.replace(/\\/g, '/').replace(/\/+$/, '');
    return /^[A-Za-z]:$/.test(stripped) ? `${stripped}/` : stripped || '/';
  };
  const normPath = norm(rawPath);
  const match = roots
    .filter((root) => Boolean(root?.trim()))
    .map((root) => ({ root, norm: norm(root) }))
    .sort((a, b) => b.norm.length - a.norm.length)
    .find(({ norm: rootNorm }) => {
      const caseInsensitive = /^[A-Za-z]:\//.test(rootNorm);
      const left = caseInsensitive ? normPath.toLowerCase() : normPath;
      const right = caseInsensitive ? rootNorm.toLowerCase() : rootNorm;
      return (
        left === right ||
        left.startsWith(
          right === '/' ? '/' : right.endsWith('/') ? right : `${right}/`,
        )
      );
    });
  if (!match) return [{ label: rawPath, path: rawPath }];
  const sep =
    match.root.includes('\\') && !match.root.includes('/') ? '\\' : '/';
  const baseRoot =
    match.root === '/' || /^[A-Za-z]:[\\/]$/.test(match.root)
      ? match.root
      : match.root.replace(/[\\/]+$/, '');
  const rel = normPath.slice(match.norm.length);
  const trail: BreadcrumbEntry[] = [{ label: match.root, path: match.root }];
  let current = baseRoot;
  for (const seg of rel.split('/').filter(Boolean)) {
    current =
      current.endsWith('/') || current.endsWith('\\')
        ? `${current}${seg}`
        : `${current}${sep}${seg}`;
    trail.push({ label: seg, path: current });
  }
  return trail;
}

export function nodeSupportsDirectoryListing(node: WorkerGatewayNode): boolean {
  return (
    node.capabilities.length === 0 ||
    node.capabilities.includes('files/list-dir/1')
  );
}

export const PersonalWorkerDirectoryBrowser = React.forwardRef<
  HTMLDivElement,
  PersonalWorkerDirectoryBrowserProps
>(function PersonalWorkerDirectoryBrowser(
  {
    node,
    client,
    path,
    onPathChange,
    isolationClass,
    onIsolationClassChange,
    onBrowsingChange,
    probeError,
    onProbeErrorChange,
    disabled = false,
  },
  ref,
) {
  const copy = useComputeNodesMessages();
  const [browseBusy, setBrowseBusy] = useState(false);
  const [browseError, setBrowseError] = useState<string | null>(null);
  const [browseUnsupported, setBrowseUnsupported] = useState(
    !nodeSupportsDirectoryListing(node),
  );
  const [currentDir, setCurrentDir] = useState<string>('');
  const [breadcrumbs, setBreadcrumbs] = useState<readonly BreadcrumbEntry[]>(
    [],
  );
  const [directories, setDirectories] = useState<readonly DirectoryListEntry[]>(
    [],
  );
  const [truncated, setTruncated] = useState(false);
  const [space, setSpace] = useState<{
    nodeId: string;
    path: string;
    bytes: number;
    sampledAt: number;
  }>();

  const [probeBusy, setProbeBusy] = useState(false);
  const [probeState, setProbeState] = useState<{
    readonly nodeId: string;
    readonly path: string;
    readonly canonicalPath: string;
  } | null>(null);

  const browseSeqRef = useRef(0);
  const selectionSeqRef = useRef(0);
  const browseAbortRef = useRef<AbortController | null>(null);
  const probeSeqRef = useRef(0);
  const probeAbortRef = useRef<AbortController | null>(null);
  const activeNodeIdRef = useRef(node.nodeId);
  activeNodeIdRef.current = node.nodeId;
  const activePathRef = useRef(path.trim());
  activePathRef.current = path.trim();
  const allowedRootsRef = useRef(node.allowedRoots);
  allowedRootsRef.current = node.allowedRoots;
  const onPathChangeRef = useRef(onPathChange);
  onPathChangeRef.current = onPathChange;
  const onBrowsingChangeRef = useRef(onBrowsingChange);
  onBrowsingChangeRef.current = onBrowsingChange;

  const updateBrowseBusy = useCallback((next: boolean) => {
    setBrowseBusy(next);
    onBrowsingChangeRef.current?.(next || !!probeAbortRef.current);
  }, []);

  useEffect(
    () => () => {
      onBrowsingChangeRef.current?.(false);
    },
    [],
  );

  const cancelBrowse = useCallback(() => {
    browseSeqRef.current += 1;
    browseAbortRef.current?.abort();
    browseAbortRef.current = null;
    setSpace(undefined);
    updateBrowseBusy(false);
  }, [updateBrowseBusy]);

  const cancelProbe = useCallback(() => {
    probeSeqRef.current += 1;
    probeAbortRef.current?.abort();
    probeAbortRef.current = null;
    onBrowsingChangeRef.current?.(!!browseAbortRef.current);
    setProbeBusy(false);
    setProbeState(null);
    onProbeErrorChange();
  }, [onProbeErrorChange]);

  useEffect(
    () => () => {
      browseSeqRef.current += 1;
      browseAbortRef.current?.abort();
      probeSeqRef.current += 1;
      probeAbortRef.current?.abort();
    },
    [],
  );

  const loadDirectory = useCallback(
    async (
      targetPath: string,
      nextTrail: readonly BreadcrumbEntry[],
      syncSelection: boolean,
    ) => {
      const cleanPath = targetPath;
      if (!cleanPath.trim() || !node.online || node.status !== 'ACTIVE') return;
      const requestNodeId = node.nodeId;
      const seq = (browseSeqRef.current += 1);
      const selectionSeq = selectionSeqRef.current;
      browseAbortRef.current?.abort();
      const controller = new AbortController();
      browseAbortRef.current = controller;
      updateBrowseBusy(true);
      setSpace(undefined);
      setBrowseError(null);
      try {
        const result = await client.listDirectory(
          requestNodeId,
          cleanPath,
          controller.signal,
        );
        if (
          controller.signal.aborted ||
          seq !== browseSeqRef.current ||
          activeNodeIdRef.current !== requestNodeId
        ) {
          return;
        }
        if (!result.exists || !result.isDirectory || !result.allowed) {
          const reason =
            result.reason ||
            (!result.exists
              ? 'not_found'
              : !result.isDirectory
                ? 'not_a_directory'
                : 'local_policy_denied');
          setDirectories([]);
          setTruncated(false);
          setBrowseError(copy.workspaceProbeBlocked(reason));
          return;
        }
        const canonical = result.canonicalPath ?? cleanPath;
        const normalizedTrail =
          nextTrail.length > 0
            ? [
                ...nextTrail.slice(0, -1),
                {
                  label: nextTrail[nextTrail.length - 1]!.label,
                  path: canonical,
                },
              ]
            : [{ label: canonical, path: canonical }];
        setCurrentDir(canonical);
        setBreadcrumbs(normalizedTrail);
        setDirectories(result.directories);
        setTruncated(result.truncated);
        setBrowseUnsupported(false);
        if (selectionSeq === selectionSeqRef.current) {
          if (result.diskFreeBytes !== undefined) {
            setSpace({
              nodeId: requestNodeId,
              path: (syncSelection ? canonical : cleanPath).trim(),
              bytes: result.diskFreeBytes,
              sampledAt: Date.now(),
            });
          }
          if (syncSelection) onPathChangeRef.current(canonical);
        }
      } catch (failure) {
        if (
          controller.signal.aborted ||
          seq !== browseSeqRef.current ||
          activeNodeIdRef.current !== requestNodeId
        ) {
          return;
        }
        if (
          isWorkerGatewayClientError(failure) &&
          failure.code !== 'personal_worker_not_found' &&
          (failure.isUnsupported ||
            failure.code === 'personal_worker_unsupported' ||
            failure.code === 'personal_worker_list_directory_unsupported')
        ) {
          setBrowseUnsupported(true);
          setDirectories([]);
          setTruncated(false);
          setBrowseError(null);
          return;
        }
        setTruncated(false);
        setBrowseError(formatWorkerGatewayError(failure, copy));
      } finally {
        if (seq === browseSeqRef.current) {
          updateBrowseBusy(false);
          if (browseAbortRef.current === controller) {
            browseAbortRef.current = null;
          }
        }
      }
    },
    [client, copy, node.nodeId, node.online, node.status, updateBrowseBusy],
  );

  const defaultRoot = node.allowedRoots[0] ?? '';
  const supportsList = nodeSupportsDirectoryListing(node);

  const resetProbeLocal = useCallback(() => {
    probeSeqRef.current += 1;
    probeAbortRef.current?.abort();
    probeAbortRef.current = null;
    setProbeBusy(false);
    setProbeState(null);
    onBrowsingChangeRef.current?.(!!browseAbortRef.current);
  }, []);

  useEffect(() => {
    cancelBrowse();
    resetProbeLocal();
    setBrowseError(null);
    setDirectories([]);
    setTruncated(false);
    setCurrentDir('');
    setBreadcrumbs([]);
    setBrowseUnsupported(!supportsList);
    if (!node.online || node.status !== 'ACTIVE' || !defaultRoot) return;
    if (!supportsList) return;
    const initialPath = activePathRef.current || defaultRoot;
    void loadDirectory(
      initialPath,
      buildInitialTrail(initialPath, allowedRootsRef.current),
      false,
    );
  }, [
    cancelBrowse,
    defaultRoot,
    loadDirectory,
    node.nodeId,
    node.online,
    node.status,
    resetProbeLocal,
    supportsList,
  ]);

  const handleSelectRoot = (root: string) => {
    const target = root.trim();
    const sameSelection = target === activePathRef.current;
    if (target === currentDir.trim() && sameSelection && !browseError) return;
    selectionSeqRef.current += 1;
    if (!sameSelection) {
      cancelProbe();
      onPathChange(root);
    }
    if (supportsList && node.online && node.status === 'ACTIVE') {
      void loadDirectory(root, [{ label: root, path: root }], !sameSelection);
    }
  };

  const handleOpenChild = (entry: DirectoryListEntry) => {
    const sameSelection = entry.canonicalPath.trim() === activePathRef.current;
    if (!sameSelection) {
      selectionSeqRef.current += 1;
      cancelProbe();
      onPathChange(entry.canonicalPath);
    }
    const nextTrail = [
      ...(breadcrumbs.length > 0
        ? breadcrumbs
        : currentDir
          ? [{ label: currentDir, path: currentDir }]
          : []),
      { label: entry.name, path: entry.canonicalPath },
    ];
    void loadDirectory(entry.canonicalPath, nextTrail, !sameSelection);
  };

  const handleBreadcrumb = (index: number) => {
    const target = breadcrumbs[index];
    if (!target) return;
    const sameSelection = target.path.trim() === activePathRef.current;
    if (
      target.path.trim() === currentDir.trim() &&
      sameSelection &&
      !browseError
    )
      return;
    selectionSeqRef.current += 1;
    if (!sameSelection) {
      cancelProbe();
      onPathChange(target.path);
    }
    void loadDirectory(
      target.path,
      breadcrumbs.slice(0, index + 1),
      !sameSelection,
    );
  };

  const handleManualPathChange = (nextPath: string) => {
    if (nextPath.trim() === activePathRef.current) {
      onPathChange(nextPath);
      return;
    }
    selectionSeqRef.current += 1;
    cancelBrowse();
    cancelProbe();
    onPathChange(nextPath);
  };

  const handleProbe = async () => {
    const requestPath = path.trim();
    if (!requestPath || !node.online || node.status !== 'ACTIVE') return;
    selectionSeqRef.current += 1;
    const requestNodeId = node.nodeId;
    const seq = (probeSeqRef.current += 1);
    probeAbortRef.current?.abort();
    const controller = new AbortController();
    probeAbortRef.current = controller;
    setProbeBusy(true);
    setSpace(undefined);
    onBrowsingChangeRef.current?.(true);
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
        activeNodeIdRef.current !== requestNodeId ||
        activePathRef.current !== requestPath
      ) {
        return;
      }
      const reason = directoryProbeReason(result);
      if (reason) {
        onProbeErrorChange(copy.workspaceProbeBlocked(reason));
        return;
      }
      const canonicalPath = result.canonicalPath!.trim();
      if (result.diskFreeBytes !== undefined) {
        setSpace({
          nodeId: requestNodeId,
          path: canonicalPath,
          bytes: result.diskFreeBytes,
          sampledAt: Date.now(),
        });
      }
      onProbeErrorChange();
      setProbeState({
        nodeId: requestNodeId,
        path: requestPath,
        canonicalPath,
      });
      if (canonicalPath !== requestPath) {
        onPathChangeRef.current(canonicalPath);
      }
    } catch (failure) {
      if (
        controller.signal.aborted ||
        seq !== probeSeqRef.current ||
        activeNodeIdRef.current !== requestNodeId ||
        activePathRef.current !== requestPath
      ) {
        return;
      }
      onProbeErrorChange(formatWorkerGatewayError(failure, copy));
    } finally {
      if (seq === probeSeqRef.current) {
        setProbeBusy(false);
        probeAbortRef.current = null;
        onBrowsingChangeRef.current?.(!!browseAbortRef.current);
      }
    }
  };

  const cleanPath = path.trim();
  const activeProbe =
    !probeError &&
    probeState?.nodeId === node.nodeId &&
    (probeState.path === cleanPath || probeState.canonicalPath === cleanPath)
      ? probeState
      : null;
  const singleRoot = node.allowedRoots.length === 1;
  const showAllowedRoots =
    node.allowedRoots.length > 0 &&
    (!singleRoot ||
      !isPathWithinRoot(path, defaultRoot) ||
      Boolean(browseError) ||
      (breadcrumbs.length === 0 && !browseBusy));
  const nodeReady = node.online && node.status === 'ACTIVE';

  return (
    <div
      ref={ref}
      className="min-w-0 space-y-3"
      data-testid="personal-worker-directory-browser"
    >
      {!nodeReady && node.onlineState !== 'UNKNOWN' && (
        <p
          role="alert"
          className="rounded border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
        >
          {copy.remoteDirectoryNodeOffline}
        </p>
      )}

      {nodeReady && node.allowedRoots.length === 0 && (
        <p className="text-xs text-muted-foreground">
          {copy.remoteDirectoryNoRoots}
        </p>
      )}

      <div className="min-w-0 space-y-2">
        <Label htmlFor="managed-personal-worker-path">
          {copy.workspacePathLabel}
        </Label>
        <div className="flex flex-wrap gap-1.5">
          <Input
            id="managed-personal-worker-path"
            aria-describedby={
              nodeReady && browseUnsupported
                ? 'managed-worker-path-hint'
                : undefined
            }
            value={path}
            disabled={disabled || !nodeReady}
            onChange={(event) => handleManualPathChange(event.target.value)}
            placeholder={copy.workspacePathPlaceholder}
            autoComplete="off"
            className="min-w-0 grow basis-40 font-mono text-xs"
          />
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={
              disabled ||
              probeBusy ||
              !nodeReady ||
              !cleanPath ||
              cleanPath.length > 1024
            }
            onClick={() => void handleProbe()}
          >
            {probeBusy ? copy.workspaceProbing : copy.workspaceProbe}
          </Button>
        </div>
        {nodeReady && (
          <WorkerDirectorySpace
            node={node}
            measurement={
              space?.nodeId === node.nodeId &&
              space.path === cleanPath &&
              !probeError
                ? space
                : undefined
            }
          />
        )}
        {nodeReady && browseUnsupported && (
          <p
            id="managed-worker-path-hint"
            role="status"
            data-testid="remote-directory-unsupported"
            className="text-xs text-muted-foreground"
          >
            {copy.remoteDirectoryBrowseUnsupported}
          </p>
        )}
        {cleanPath.length > 1024 && (
          <p role="alert" className="text-xs text-destructive">
            {copy.workspaceProbeBlocked('path_exceeds_1024_characters')}
          </p>
        )}
        {showAllowedRoots && (
          <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            {copy.workspaceAllowedRootsHint}
            {node.allowedRoots.map((root) => (
              <Button
                key={root}
                type="button"
                size="sm"
                variant={path === root ? 'secondary' : 'outline'}
                aria-pressed={path === root}
                disabled={disabled || !nodeReady}
                className="h-6 min-w-0 max-w-full px-2 font-mono text-xs"
                onClick={() => handleSelectRoot(root)}
              >
                <span className="min-w-0 truncate">{root}</span>
              </Button>
            ))}
          </div>
        )}
      </div>

      {(probeError || activeProbe) && (
        <div
          role={probeError ? 'alert' : 'status'}
          data-testid="remote-directory-probe-result"
          className={
            probeError
              ? 'rounded border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive [overflow-wrap:anywhere]'
              : 'rounded border border-border bg-muted/40 px-2.5 py-1.5 text-xs text-foreground [overflow-wrap:anywhere]'
          }
        >
          {probeError || copy.workspaceProbeAllowed(activeProbe?.canonicalPath)}
        </div>
      )}

      {nodeReady && !browseUnsupported && node.allowedRoots.length > 0 && (
        <div
          className="min-w-0 space-y-2 rounded-md border border-border p-2.5"
          data-testid="remote-directory-tree"
        >
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-1.5">
            <nav
              aria-label={copy.remoteDirectoryCurrent}
              className="flex min-w-0 max-w-full flex-wrap items-center gap-1 text-xs"
            >
              {breadcrumbs.map((crumb, index) => (
                <React.Fragment key={`${crumb.path}-${index}`}>
                  {index > 0 && (
                    <span aria-hidden="true" className="text-muted-foreground">
                      /
                    </span>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={disabled || browseBusy}
                    className="h-6 min-w-0 max-w-full px-1.5 font-mono text-xs"
                    title={crumb.path}
                    onClick={() => handleBreadcrumb(index)}
                  >
                    <span className="min-w-0 truncate">
                      {index === 0 && !singleRoot
                        ? crumb.label
                        : pathBasename(crumb.label)}
                    </span>
                  </Button>
                </React.Fragment>
              ))}
            </nav>
            {breadcrumbs.length > 1 && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={disabled || browseBusy}
                className="h-6 shrink-0 px-2 text-xs"
                onClick={() => handleBreadcrumb(breadcrumbs.length - 2)}
              >
                {copy.remoteDirectoryUp}
              </Button>
            )}
          </div>

          {browseBusy && (
            <p role="status" className="text-xs text-muted-foreground">
              {copy.remoteDirectoryBrowseLoading}
            </p>
          )}

          {!browseBusy && browseError && (
            <p
              role="alert"
              className="rounded border border-destructive/40 bg-destructive/10 px-2 py-1 text-xs text-destructive"
            >
              {browseError}
            </p>
          )}

          {!browseBusy &&
            !browseError &&
            Boolean(currentDir) &&
            directories.length === 0 && (
              <p className="text-xs text-muted-foreground">
                {copy.remoteDirectoryBrowseEmpty}
              </p>
            )}

          {!browseBusy && !browseError && directories.length > 0 && (
            <ul
              className="max-h-44 min-w-0 space-y-1 overflow-y-auto"
              role="list"
              data-testid="remote-directory-list"
            >
              {directories.map((entry) => (
                <li
                  key={`${entry.name}:${entry.canonicalPath}`}
                  className="min-w-0"
                >
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={disabled}
                    className="h-7 w-full min-w-0 justify-start px-2 font-mono text-xs"
                    onClick={() => handleOpenChild(entry)}
                  >
                    <span className="min-w-0 truncate">{entry.name}</span>
                  </Button>
                </li>
              ))}
            </ul>
          )}

          {!browseBusy && !browseError && truncated && (
            <p className="text-xs text-muted-foreground">
              {copy.remoteDirectoryBrowseTruncated}
            </p>
          )}
        </div>
      )}

      <div className="space-y-1">
        <span className="block text-xs font-medium text-foreground">
          {copy.workspaceIsolationLabel}
        </span>
        <div
          role="group"
          aria-label={copy.workspaceIsolationLabel}
          aria-describedby="managed-worker-isolation-hint"
          className="flex flex-wrap gap-1.5"
        >
          {(['session', 'workspace'] as const).map((option) => (
            <Button
              key={option}
              type="button"
              size="sm"
              disabled={disabled || !nodeReady}
              variant={isolationClass === option ? 'default' : 'outline'}
              aria-pressed={isolationClass === option}
              onClick={() => onIsolationClassChange(option)}
            >
              {option === 'session'
                ? copy.workspaceIsolationSession
                : copy.workspaceIsolationWorkspace}
            </Button>
          ))}
        </div>
        <p
          id="managed-worker-isolation-hint"
          className="text-xs text-muted-foreground"
        >
          {isolationClass === 'session'
            ? copy.workspaceIsolationSessionHint
            : copy.workspaceIsolationWorkspaceHint}
        </p>
      </div>
    </div>
  );
});
