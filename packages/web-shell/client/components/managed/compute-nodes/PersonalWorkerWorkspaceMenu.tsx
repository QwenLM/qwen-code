/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import {
  CopyIcon,
  EllipsisIcon,
  FileDiffIcon,
  GitBranchIcon,
  GitBranchPlusIcon,
  PencilIcon,
  RefreshCwIcon,
  Trash2Icon,
} from 'lucide-react';
import { useI18n } from '../../../i18n';
import { writeClipboardText } from '../../../utils/clipboard';
import sidebarStyles from '../../sidebar/WebShellSidebar.module.css';
import { Button } from '../../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../../ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../ui/dropdown-menu';
import { Input } from '../../ui/input';
import { useManagedGitMenu } from '../use-managed-git-menu';
import { usePersonalWorkerCatalog } from './PersonalWorkerCatalogProvider';
import { withWorkerTimeout } from './personal-worker-binding';
import {
  formatPersonalWorkerGitUnavailable,
  WorkerDiff,
  type PersonalWorkerDiffState,
  type PersonalWorkerGitResult,
} from './PersonalWorkerDiffDialog';
import { type PersonalWorkerWorkspaceMeta } from './personal-worker-workspace-meta';
import { PersonalWorkerWorktreeCreateDialog } from './PersonalWorkerWorktreeCreateDialog';
import { PersonalWorkerWorktreeRemoveDialog } from './PersonalWorkerWorktreeRemoveDialog';
import { isWorkerGatewayClientError } from './worker-gateway-client';
import { WORKTREE_CAPABILITY } from './worker-worktree-client';
import { useWorkerWorkspaceMessages } from './worker-workspace-messages';

type Panel =
  | 'rename'
  | 'remove'
  | 'diff'
  | 'worktree-create'
  | 'worktree-remove';

type GitResult = PersonalWorkerGitResult;

// Bound automatic reads across all mounted navigation lists. Interactive diffs never queue behind them.
const waiting = new Set<() => void>();
let running = 0;
function scheduleStatus(task: () => Promise<void>) {
  function start() {
    waiting.delete(start);
    running++;
    void task().finally(() => {
      running--;
      waiting.values().next().value?.();
    });
  }
  if (running < 2) start();
  else waiting.add(start);
  return () => waiting.delete(start);
}

export function PersonalWorkerWorkspaceMenu({
  meta,
  label,
  legacyBinding,
  onSelectWorkspace,
}: {
  meta: PersonalWorkerWorkspaceMeta;
  label: string;
  legacyBinding: boolean;
  onSelectWorkspace?: (workspaceId: string) => void;
}) {
  const { t } = useI18n();
  const copy = useWorkerWorkspaceMessages();
  const {
    readWorkspaceGit,
    manageWorkspace,
    inspectWorktree,
    createWorktree,
    preflightRemoveWorktree,
    removeWorktree,
    nodes,
    workspaces,
    supported,
    notifyWorkspaceBound,
    notifyWorkspaceRemoved,
  } = usePersonalWorkerCatalog();
  const { canonicalRoot, workspaceId, nodeState } = meta;
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useManagedGitMenu();
  const [open, setOpen] = useState(false);
  const [panel, setPanel] = useState<Panel>();
  const [notice, setNotice] = useState('');
  const [name, setName] = useState(label);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const git =
    supported && canonicalRoot && !legacyBinding && nodeState === 'ONLINE'
      ? readWorkspaceGit
      : undefined;
  const summary = useRef<HTMLDivElement>(null);
  const direct = useRef<HTMLButtonElement>(null);
  const fromSummary = useRef(false);
  const [visible, setVisible] = useState(
    typeof IntersectionObserver === 'undefined',
  );
  const [status, setStatus] = useState<GitResult | 'upgrade'>();
  const [failed, setFailed] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [diff, setDiff] = useState<PersonalWorkerDiffState>();
  const [diffRetry, setDiffRetry] = useState(0);
  useEffect(() => {
    if (!summary.current || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([entry]) =>
      setVisible(entry.isIntersecting),
    );
    observer.observe(summary.current);
    return () => observer.disconnect();
  }, []);
  const operation =
    panel === 'diff'
      ? 'diff'
      : open || (visible && !status)
        ? 'status'
        : undefined;
  useEffect(() => {
    if (!git) {
      setStatus(undefined);
      setDiff(undefined);
      setFailed(false);
      return;
    }
    if (!operation) return;
    const controller = new AbortController();
    if (operation === 'status') setFailed(false);
    const load = async () => {
      try {
        const result = await withWorkerTimeout(controller.signal, (signal) =>
          git(workspaceId, operation, signal),
        );
        if (controller.signal.aborted) return;
        setStatus((previous) => ({
          branch: result.branch,
          changed: result.changed,
          ...(typeof result.isWorktree === 'boolean'
            ? { isWorktree: result.isWorktree }
            : typeof previous === 'object' &&
                typeof previous.isWorktree === 'boolean'
              ? { isWorktree: previous.isWorktree }
              : {}),
        }));
        if (operation === 'diff') setDiff(result);
      } catch (failure) {
        if (controller.signal.aborted) return;
        const reason =
          isWorkerGatewayClientError(failure) && failure.status === 501
            ? 'upgrade'
            : 'failed';
        if (operation === 'diff') {
          if (
            isWorkerGatewayClientError(failure) &&
            failure.status === 409 &&
            failure.code === 'workspace_git_not_repository'
          ) {
            setDiff('notRepo');
          } else {
            setDiff(reason === 'failed' ? 'failed' : undefined);
          }
        }
        if (operation === 'status') {
          setStatus(reason === 'upgrade' ? 'upgrade' : undefined);
          setFailed(reason === 'failed');
        } else if (reason === 'upgrade') {
          setStatus('upgrade');
        }
      }
    };
    const cancel = operation === 'status' ? scheduleStatus(load) : undefined;
    if (operation === 'diff') void load();
    return () => {
      cancel?.();
      controller.abort();
    };
  }, [git, operation, workspaceId, retryNonce, diffRetry]);
  const upgrade = legacyBinding || status === 'upgrade';
  const probePending = Boolean(git && status === undefined && !failed);
  const manage =
    supported && canonicalRoot && !upgrade && !probePending
      ? manageWorkspace
      : undefined;
  const node = meta.nodeId
    ? nodes.find((item) => item.nodeId === meta.nodeId)
    : undefined;
  const workspaceRecord = workspaces.find(
    (item) => item.workspaceId === workspaceId,
  );
  const nodeSupportsWorktree =
    node?.capabilities.includes(WORKTREE_CAPABILITY) === true;
  const isGitRepo = typeof status === 'object';
  const statusIsWorktree =
    typeof status === 'object' ? status.isWorktree : undefined;
  const isLinkedWorktree =
    statusIsWorktree === true ||
    (statusIsWorktree !== false &&
      Boolean(meta.sourceWorkspaceId ?? workspaceRecord?.sourceWorkspaceId));
  const showCreateWorktree = Boolean(
    git &&
      !upgrade &&
      nodeSupportsWorktree &&
      inspectWorktree &&
      createWorktree &&
      isGitRepo,
  );
  const showRemoveWorktree = Boolean(
    git &&
      !upgrade &&
      !probePending &&
      nodeSupportsWorktree &&
      preflightRemoveWorktree &&
      removeWorktree &&
      isLinkedWorktree,
  );
  const unavailable = formatPersonalWorkerGitUnavailable(
    nodeState,
    copy,
    t('gitDiff.unavailable'),
  );
  const diffTitle = `${t('sidebar.workspaceDiff')} · ${t('sidebar.workspaceReadOnly')}`;
  const removing = panel === 'remove';
  const title =
    panel === 'diff'
      ? diffTitle
      : removing
        ? t('sidebar.removeWorkspace')
        : t('sidebar.renameWorkspaceTitle');

  function show(next: Panel, inline = false) {
    fromSummary.current = inline;
    if (!inline) menu.beginHandoff();
    setDiff(undefined);
    setPanel(next);
    setName(label);
    setError('');
  }

  async function submit() {
    if (!manage || busy || (panel !== 'rename' && panel !== 'remove')) return;
    const displayName = name.trim();
    if (
      !removing &&
      (!displayName || displayName.length > 128 || /\p{Cc}/u.test(displayName))
    ) {
      setError(t('managed.newWorkspaceNameInvalid'));
      return;
    }
    setBusy(true);
    setError('');
    try {
      await withWorkerTimeout(undefined, (signal) =>
        manage(
          workspaceId,
          removing
            ? { operation: 'remove' }
            : { operation: 'rename', displayName },
          signal,
        ),
      );
      setPanel(undefined);
    } catch (failure) {
      setError(
        isWorkerGatewayClientError(failure) && failure.isUnsupported
          ? copy.managementUnavailable
          : removing
            ? t('sidebar.removeWorkspaceError')
            : t('sidebar.renameWorkspaceFailed'),
      );
    } finally {
      setBusy(false);
    }
  }

  const branch =
    typeof status === 'object' ? (status.branch ?? t('git.detached')) : '';
  const statusText = upgrade
    ? copy.upgradeWorker
    : !git
      ? unavailable
      : failed
        ? t('gitDiff.error')
        : typeof status === 'object'
          ? `${branch} · ${copy.changedFiles(status.changed)}`
          : t('gitDiff.loading');
  return (
    <>
      <DropdownMenu
        open={open}
        onOpenChange={(next) => {
          if (next && failed) setRetryNonce((value) => value + 1);
          setOpen(next);
          setNotice('');
        }}
      >
        <DropdownMenuTrigger asChild ref={trigger}>
          <button
            type="button"
            className={sidebarStyles.workspaceHeaderAction}
            title={t('sidebar.workerWorkspaceActions')}
            aria-label={`${t('sidebar.workerWorkspaceActions')}: ${label}`}
          >
            <EllipsisIcon size={16} aria-hidden="true" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          collisionPadding={8}
          className="w-72 max-w-[calc(100vw-1rem)] [overflow-wrap:anywhere] [@media(pointer:coarse)]:[&_[role=menuitem]]:min-h-10"
          {...menu.menuProps}
        >
          <div className="px-1.5 py-1 text-xs text-muted-foreground">
            {copy.standaloneRemotePathLabel}
            <div
              dir="ltr"
              className="max-h-24 overflow-auto font-mono whitespace-pre-wrap text-foreground select-text"
            >
              {canonicalRoot || t('composerAdd.unavailable')}
            </div>
          </div>
          <DropdownMenuItem
            disabled={!canonicalRoot}
            onSelect={(event) => {
              event.preventDefault();
              if (canonicalRoot)
                void writeClipboardText(canonicalRoot).then(
                  () => setNotice(t('localFiles.browser.pathCopied')),
                  () => setNotice(t('sidebar.copyWorkspacePathFailed')),
                );
            }}
          >
            <CopyIcon />
            {t('sidebar.copyWorkspacePath')}
          </DropdownMenuItem>
          {notice && (
            <div role="status" className="px-1.5 text-xs">
              {notice}
            </div>
          )}
          <DropdownMenuSeparator />
          <div
            role="status"
            className="px-1.5 py-1 text-xs text-muted-foreground"
          >
            {statusText}
          </div>
          <DropdownMenuItem
            disabled={!git || upgrade}
            onSelect={() => show('diff')}
          >
            <FileDiffIcon />
            {diffTitle}
          </DropdownMenuItem>
          {showCreateWorktree && (
            <DropdownMenuItem onSelect={() => show('worktree-create')}>
              <GitBranchPlusIcon />
              {copy.createWorktreeAction}
            </DropdownMenuItem>
          )}
          {failed && git && !upgrade && (
            <DropdownMenuItem
              onSelect={(event) => {
                event.preventDefault();
                setFailed(false);
                setRetryNonce((value) => value + 1);
              }}
            >
              <RefreshCwIcon />
              {t('common.retry')}
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
          {manage || showRemoveWorktree ? (
            <>
              {manage && (
                <DropdownMenuItem onSelect={() => show('rename')}>
                  <PencilIcon />
                  {t('sidebar.renameWorkspace')}
                </DropdownMenuItem>
              )}
              {manage && (
                <DropdownMenuItem
                  variant="destructive"
                  onSelect={() => show('remove')}
                >
                  <Trash2Icon />
                  {t('sidebar.removeWorkspace')}
                </DropdownMenuItem>
              )}
              {showRemoveWorktree && (
                <DropdownMenuItem
                  variant="destructive"
                  onSelect={() => show('worktree-remove')}
                >
                  <Trash2Icon />
                  {copy.removeWorktreeAction}
                </DropdownMenuItem>
              )}
            </>
          ) : probePending ? (
            <div className="px-1.5 py-1 text-xs text-muted-foreground">
              {t('managed.loading')}
            </div>
          ) : (
            <div className="px-1.5 py-1 text-xs text-muted-foreground">
              {copy.managementUnavailable}
            </div>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <div
        ref={summary}
        className="order-last min-w-0 basis-full ps-7 pe-1 pb-1"
      >
        <button
          type="button"
          ref={direct}
          disabled={!git || upgrade}
          title={statusText}
          aria-label={`${diffTitle}: ${label} · ${statusText}`}
          className="flex min-h-6 w-full items-center gap-1 rounded text-xs text-muted-foreground tabular-nums enabled:hover:bg-accent enabled:hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-9"
          onClick={() => show('diff', true)}
        >
          <GitBranchIcon size={14} className="shrink-0" aria-hidden="true" />
          {git && typeof status === 'object' ? (
            <>
              <bdi className="truncate">{branch}</bdi> ·{' '}
              <span className="shrink-0">
                {copy.changedFiles(status.changed)}
              </span>
            </>
          ) : (
            <span className="truncate">
              {upgrade ? t('gitDiff.unavailable') : statusText}
            </span>
          )}
        </button>
      </div>
      {(panel === 'diff' || panel === 'rename' || panel === 'remove') && (
        <Dialog
          open
          onOpenChange={(next) => {
            if (!next && !busy) {
              setPanel(undefined);
              setDiff(undefined);
            }
          }}
        >
          <DialogContent
            className={panel === 'diff' ? 'sm:max-w-3xl' : undefined}
            showCloseButton={panel === 'diff'}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              (fromSummary.current && !direct.current?.disabled
                ? direct
                : trigger
              ).current?.focus();
            }}
          >
            <DialogTitle className="pe-8">{title}</DialogTitle>
            <DialogDescription className="[overflow-wrap:anywhere]">
              {label} · <bdi dir="ltr">{canonicalRoot}</bdi>
              {removing && (
                <span className="mt-2 block text-foreground">
                  {copy.removeConfirmation}
                </span>
              )}
            </DialogDescription>
            {panel === 'diff' ? (
              upgrade ? (
                copy.upgradeWorker
              ) : !git ? (
                unavailable
              ) : (
                <WorkerDiff
                  result={diff}
                  onRetry={() => {
                    setDiff(undefined);
                    setDiffRetry((value) => value + 1);
                  }}
                />
              )
            ) : (
              <form
                className="grid gap-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  void submit();
                }}
              >
                {!removing && (
                  <Input
                    aria-label={t('managed.newWorkspaceName')}
                    value={name}
                    disabled={busy}
                    onChange={(event) => setName(event.target.value)}
                  />
                )}
                {(error || !manage) && (
                  <p role="alert" className="text-destructive">
                    {error || copy.managementUnavailable}
                  </p>
                )}
                <div className="flex flex-wrap justify-end gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy}
                    onClick={() => setPanel(undefined)}
                  >
                    {copy.cancel}
                  </Button>
                  <Button
                    type="submit"
                    variant={removing ? 'destructive' : 'default'}
                    disabled={busy || !manage}
                  >
                    {busy
                      ? t('managed.loading')
                      : removing
                        ? title
                        : t('managed.queue.save')}
                  </Button>
                </div>
              </form>
            )}
          </DialogContent>
        </Dialog>
      )}
      {panel === 'worktree-create' && inspectWorktree && createWorktree && (
        <PersonalWorkerWorktreeCreateDialog
          open
          workspaceId={workspaceId}
          label={label}
          canonicalRoot={canonicalRoot}
          inspectWorktree={inspectWorktree}
          createWorktree={createWorktree}
          returnFocusRef={trigger}
          onWorkspaceBound={() => notifyWorkspaceBound()}
          onCreated={(result) => {
            notifyWorkspaceBound(result.workspace);
            onSelectWorkspace?.(result.workspace.workspaceId);
          }}
          onOpenChange={(next) => {
            if (!next) setPanel(undefined);
          }}
        />
      )}
      {panel === 'worktree-remove' &&
        preflightRemoveWorktree &&
        removeWorktree && (
          <PersonalWorkerWorktreeRemoveDialog
            open
            workspaceId={workspaceId}
            label={label}
            canonicalRoot={canonicalRoot}
            preflightRemoveWorktree={preflightRemoveWorktree}
            removeWorktree={removeWorktree}
            returnFocusRef={trigger}
            onRemoved={(result) => {
              setPanel(undefined);
              notifyWorkspaceRemoved?.(
                result.workspaceUnbound === true ? workspaceId : undefined,
              );
            }}
            onUnbindOnly={manage ? () => setPanel('remove') : undefined}
            onPartialFailureClose={() => {
              setPanel(undefined);
              notifyWorkspaceRemoved?.(workspaceId);
            }}
            onOpenChange={(next) => {
              if (!next) setPanel(undefined);
            }}
          />
        )}
    </>
  );
}
