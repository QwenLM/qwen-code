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
  formatPersonalWorkerNodeStateLabel,
  type PersonalWorkerWorkspaceMeta,
} from './personal-worker-workspace-meta';
import {
  isWorkerGatewayClientError,
  type WorkerGatewayClient,
} from './worker-gateway-client';
import { useWorkerWorkspaceMessages } from './worker-workspace-messages';

type Panel = 'rename' | 'remove' | 'diff';

type ReadGit = WorkerGatewayClient['readWorkspaceGit'];
type GitResult = Awaited<ReturnType<ReadGit>>;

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
}: {
  meta: PersonalWorkerWorkspaceMeta;
  label: string;
  legacyBinding: boolean;
}) {
  const { t } = useI18n();
  const copy = useWorkerWorkspaceMessages();
  const { readWorkspaceGit, manageWorkspace, supported } =
    usePersonalWorkerCatalog();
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
  const [upgradeBlocked, setUpgradeBlocked] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [diff, setDiff] = useState<GitResult | 'upgrade' | 'failed'>();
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
        setStatus({ branch: result.branch, changed: result.changed });
        setUpgradeBlocked(false);
        if (operation === 'diff') setDiff(result);
      } catch (failure) {
        if (controller.signal.aborted) return;
        const reason =
          isWorkerGatewayClientError(failure) && failure.status === 501
            ? 'upgrade'
            : 'failed';
        if (operation === 'diff') setDiff(reason);
        if (operation === 'status') {
          setStatus(reason === 'upgrade' ? 'upgrade' : undefined);
          if (reason === 'upgrade') setUpgradeBlocked(true);
          setFailed(reason === 'failed');
        } else if (reason === 'upgrade') {
          setStatus('upgrade');
          setUpgradeBlocked(true);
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
  const upgrade = legacyBinding || upgradeBlocked || status === 'upgrade';
  const manage =
    supported &&
    canonicalRoot &&
    !upgrade &&
    !(git && status === undefined && !failed)
      ? manageWorkspace
      : undefined;
  const unavailable =
    nodeState && nodeState !== 'ONLINE'
      ? `${formatPersonalWorkerNodeStateLabel(nodeState, copy)} · ${t('gitDiff.unavailable')}`
      : t('gitDiff.unavailable');
  const diffTitle = `Diff · ${t('sidebar.workspaceReadOnly')}`;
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
    if (!manage || busy || !panel || panel === 'diff') return;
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
            title={t('sidebar.workspaceActions')}
            aria-label={`${t('sidebar.workspaceActions')}: ${label}`}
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
          {manage ? (
            <>
              <DropdownMenuItem onSelect={() => show('rename')}>
                <PencilIcon />
                {t('sidebar.renameWorkspace')}
              </DropdownMenuItem>
              <DropdownMenuItem
                variant="destructive"
                onSelect={() => show('remove')}
              >
                <Trash2Icon />
                {t('sidebar.removeWorkspace')}
              </DropdownMenuItem>
            </>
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
      {panel && (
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
    </>
  );
}

function WorkerDiff({
  result,
  onRetry,
}: {
  result?: GitResult | 'failed' | 'upgrade';
  onRetry: () => void;
}) {
  const { t } = useI18n();
  const copy = useWorkerWorkspaceMessages();
  if (result === 'failed') {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p role="alert" className="text-sm text-destructive">
          {t('gitDiff.error')}
        </p>
        <Button type="button" variant="outline" onClick={onRetry}>
          {t('common.retry')}
        </Button>
      </div>
    );
  }
  if (typeof result !== 'object')
    return result ? t('gitDiff.unavailable') : t('gitDiff.loading');
  return (
    <>
      <div className="flex min-w-0 items-center gap-1 tabular-nums">
        <GitBranchIcon size={14} className="shrink-0" aria-hidden="true" />
        <bdi className="min-w-0 [overflow-wrap:anywhere]">
          {result.branch ?? t('git.detached')}
        </bdi>{' '}
        · <span className="shrink-0">{copy.changedFiles(result.changed)}</span>
      </div>
      {result.diff ? (
        <pre
          dir="ltr"
          tabIndex={0}
          className="max-h-[60dvh] min-w-0 overflow-auto rounded-md bg-muted p-3 text-xs whitespace-pre-wrap [overflow-wrap:anywhere]"
        >
          {result.diff}
        </pre>
      ) : result.changed ? (
        t('gitDiff.noDiff')
      ) : (
        t('gitDiff.empty')
      )}
    </>
  );
}
