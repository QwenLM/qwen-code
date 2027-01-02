import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Ref,
  type RefObject,
} from 'react';
import { useI18n } from '../../i18n';
import { getShadowAwareActiveElement, isFocusUnclaimed } from '../../utils/dom';
import { GitDiffHunks } from '../changes/GitDiffHunks';
import {
  delegateOverlayEscape,
  isImeComposingEscape,
  isTopOverlay,
  useOverlayLayer,
} from '../overlays/overlay-stack';
import { sanitizeControlChars } from '../messages/toolFormatting';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../ui/dialog';
import { SessionChanges } from './git/changes/SessionChanges';
import {
  CommitChanges,
  isValidPreviewSnapshot,
} from './git/index/CommitChanges';
import {
  BranchesRemotes,
  isValidRefsSnapshot,
} from './git/refs/BranchesRemotes';
import type { ManagedSessionWorktree } from './managed-agent-provider';
import type {
  ControlRequest,
  WorkspaceGitControls,
  Locator,
  Query,
  Result,
  WorkspaceGitReadClient,
} from './managed-workspace-git';
import { escapeLiteralPath, normalizeGitCwd } from './managed-workspace-git';

interface Props {
  client: Pick<
    WorkspaceGitReadClient,
    'readWorkspaceGit' | 'inspectWorkspaceGit'
  > &
    WorkspaceGitControls;
  gitOperations?: readonly string[];
  worktree?: ManagedSessionWorktree;
  inspectTree?: ManagedSessionWorktree;
  locator: Locator;
  targetLabel?: string;
  modalRestoreFocusRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
}

type ReadGit = (query: Query, signal: AbortSignal) => Promise<Result>;

export function ManagedWorkspaceGitDialog({
  client,
  locator,
  targetLabel,
  inspectTree,
  worktree,
  gitOperations,
  modalRestoreFocusRef,
  onClose,
}: Props) {
  const { t } = useI18n();
  const [open, setOpen] = useState(true);
  const opener = useRef<Element | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const closedRef = useRef(false);
  const closeDialog = useCallback(() => {
    if (closedRef.current) return;
    closedRef.current = true;
    setOpen(false);
    onCloseRef.current();
  }, []);
  const shellId = useOverlayLayer({
    active: open,
    band: 'modal',
    preserveImeEscape: true,
    onEscape: closeDialog,
  });
  const target =
    'sessionId' in locator
      ? { sessionId: locator.sessionId }
      : { workspaceId: locator.workspaceId, cwdRelative: locator.cwdRelative };
  const treeKey =
    worktree &&
    JSON.stringify([
      worktree.id,
      worktree.revision,
      worktree.workspaceId,
      normalizeGitCwd(worktree.cwdRelative),
      worktree.baseCommit,
      worktree.branch,
    ]);
  // A grant refresh can temporarily omit the worktree. Remember only its identity.
  const [lastTreeKey, setLastTreeKey] = useState(treeKey);
  if (treeKey && treeKey !== lastTreeKey) setLastTreeKey(treeKey);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) closeDialog();
      }}
    >
      <DialogContent
        {...(targetLabel ? {} : { 'aria-describedby': undefined })}
        onEscapeKeyDown={(event) => {
          if (event.defaultPrevented) return;
          if (isImeComposingEscape(event)) {
            event.preventDefault();
            return;
          }
          if (!isTopOverlay(shellId)) {
            delegateOverlayEscape(event);
            return;
          }
          event.preventDefault();
          closeDialog();
        }}
        onOpenAutoFocus={(event) => {
          opener.current = getShadowAwareActiveElement(event.target as Element);
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const target = modalRestoreFocusRef?.current ?? opener.current;
          if (
            target instanceof HTMLElement &&
            target.isConnected &&
            !target.matches(':disabled') &&
            isFocusUnclaimed(target.getRootNode())
          ) {
            target.dataset.webShellSuppressTooltipFocus = '1';
            try {
              target.focus({ preventScroll: true });
            } finally {
              delete target.dataset.webShellSuppressTooltipFocus;
            }
          }
        }}
        className="flex flex-col overflow-hidden sm:max-w-3xl"
      >
        <DialogTitle className="pe-8">{t('branchPicker.label')}</DialogTitle>
        {targetLabel && (
          <DialogDescription className="[overflow-wrap:anywhere]">
            {sanitizeControlChars(targetLabel)}
          </DialogDescription>
        )}
        {open && (
          <Repository
            key={JSON.stringify([target, lastTreeKey])}
            worktree={worktree}
            gitOperations={gitOperations}
            inspectTree={inspectTree}
            client={client}
            locator={target}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function Repository({
  client,
  locator,
  inspectTree,
  worktree,
  gitOperations,
}: Omit<Props, 'onClose'>) {
  const { t } = useI18n();
  const [target] = useState(locator);
  const clientRef = useRef(client);
  clientRef.current = client;
  const read = useCallback<ReadGit>(
    (query, signal) =>
      clientRef.current.readWorkspaceGit({ ...target, ...query }, signal),
    [target],
  );
  const [panel, setPanel] = useState<
    'diff' | 'log' | 'changes' | 'index' | 'refs'
  >('diff');
  const [revokedScopes, setRevokedScopes] = useState({
    index: false,
    refs: false,
  });
  const [rechecking, setRechecking] = useState<'index' | 'refs' | null>(null);
  const recheckAbort = useRef<AbortController | null>(null);
  const focusAfterRecheck = useRef<'index' | 'refs' | null>(null);
  const focusFailedRecheck = useRef<'index' | 'refs' | null>(null);
  const recheckButtons = useRef<
    Partial<Record<'index' | 'refs', HTMLButtonElement | null>>
  >({});
  const indexTabRef = useRef<HTMLButtonElement>(null);
  const refsTabRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const scope = focusAfterRecheck.current;
    if (!scope) return;
    focusAfterRecheck.current = null;
    const tab = scope === 'index' ? indexTabRef.current : refsTabRef.current;
    const targetEl = tab ?? diffTabRef.current ?? statusResultRef.current;
    if (!targetEl) return;
    const root = targetEl.getRootNode();
    const active =
      root instanceof Document || root instanceof ShadowRoot
        ? root.activeElement
        : null;
    if (
      isFocusUnclaimed(root) ||
      (active?.getAttribute('role') === 'dialog' && active.contains(targetEl))
    )
      targetEl.focus();
  }, [revokedScopes]);
  useEffect(() => {
    if (rechecking !== null) return;
    const scope = focusFailedRecheck.current;
    if (!scope) return;
    focusFailedRecheck.current = null;
    const button = recheckButtons.current[scope];
    if (!button) return;
    const root = button.getRootNode();
    const active =
      root instanceof Document || root instanceof ShadowRoot
        ? root.activeElement
        : null;
    if (
      isFocusUnclaimed(root) ||
      (active?.getAttribute('role') === 'dialog' && active.contains(button))
    )
      button.focus();
  }, [rechecking]);
  useEffect(
    () => () => {
      recheckAbort.current?.abort();
    },
    [],
  );
  async function recheckScope(scope: 'index' | 'refs') {
    if (
      rechecking ||
      !client.previewWorkspaceGit ||
      !baseAllowed.includes(scope === 'index' ? 'preview' : 'refs')
    )
      return;
    recheckAbort.current?.abort();
    const controller = new AbortController();
    recheckAbort.current = controller;
    let recovered = false;
    setRechecking(scope);
    try {
      const reply =
        scope === 'index'
          ? await client.previewWorkspaceGit(
              { ...target, operation: 'preview' },
              controller.signal,
            )
          : await client.previewWorkspaceGit(
              { ...target, operation: 'refs' },
              controller.signal,
            );
      if (
        controller.signal.aborted ||
        (scope === 'index'
          ? reply.operation !== 'preview' || !isValidPreviewSnapshot(reply.data)
          : reply.operation !== 'refs' || !isValidRefsSnapshot(reply.data))
      )
        return;
      recovered = true;
      focusAfterRecheck.current = scope;
      setRevokedScopes((prev) => ({ ...prev, [scope]: false }));
    } catch {
      // Keep the local revoked marker until a probe actually succeeds.
    } finally {
      if (!controller.signal.aborted) {
        if (!recovered) focusFailedRecheck.current = scope;
        setRechecking((current) => (current === scope ? null : current));
      }
    }
  }
  const [activated, setActivated] = useState({ index: false, refs: false });
  const baseAllowed: string[] =
    Array.isArray(gitOperations) &&
    gitOperations.every((op) => typeof op === 'string') &&
    client.previewWorkspaceGit &&
    (!('sessionId' in target) || worktree?.sessionId === target.sessionId)
      ? [...new Set<string>(gitOperations)].filter(
          (op) =>
            op === 'preview' || op === 'refs' || client.mutateWorkspaceGit,
        )
      : [];
  const indexAllowed = revokedScopes.index ? [] : baseAllowed;
  const refsAllowed = revokedScopes.refs ? [] : baseAllowed;
  const isRefsOperation = (operation: string) =>
    operation === 'refs' ||
    operation === 'createBranch' ||
    operation === 'switchBranch' ||
    operation === 'removeRemote' ||
    operation === 'addRemote' ||
    operation === 'setRemote';
  const indexGranted =
    indexAllowed.includes('preview') &&
    ['stage', 'unstage', 'commit'].some((op) => indexAllowed.includes(op));
  async function call(request: ControlRequest, signal: AbortSignal) {
    const scopedAllowed = isRefsOperation(request.operation)
      ? refsAllowed
      : indexAllowed;
    if (
      signal.aborted ||
      !scopedAllowed.includes(request.operation) ||
      !client.previewWorkspaceGit
    )
      throw new Error('Unavailable');
    try {
      if (request.operation === 'preview' || request.operation === 'refs') {
        setStatusRetry((n) => n + 1);
        return await client.previewWorkspaceGit(request, signal);
      }
      if (!client.mutateWorkspaceGit) throw new Error('Unavailable');
      return await client.mutateWorkspaceGit(request, signal);
    } catch (error) {
      if (
        !signal.aborted &&
        typeof error === 'object' &&
        error !== null &&
        'status' in error &&
        (error.status === 401 || error.status === 403 || error.status === 404)
      ) {
        const key = isRefsOperation(request.operation) ? 'refs' : 'index';
        setRevokedScopes((prev) =>
          prev[key] ? prev : { ...prev, [key]: true },
        );
      }
      throw error;
    }
  }
  const inspect =
    inspectTree &&
    'sessionId' in target &&
    inspectTree.sessionId === target.sessionId
      ? client.inspectWorkspaceGit?.bind(client)
      : undefined;
  const [snapshot, setSnapshot] = useState<{
    read: ReadGit;
    revision?: number;
    status?: Extract<Result, { operation: 'status' }>['data'];
    notRepo?: boolean;
  }>();
  const [statusRetry, setStatusRetry] = useState(0);
  const [statusLoading, setStatusLoading] = useState(false);
  const lastDetachedRef = useRef<
    { read: ReadGit; detached: boolean } | undefined
  >(undefined);
  const canIndex =
    indexGranted &&
    !(snapshot?.read === read && snapshot.status?.detached) &&
    !(
      snapshot?.read === read &&
      !snapshot.status &&
      lastDetachedRef.current?.read === read &&
      lastDetachedRef.current.detached
    );
  const canRefs = refsAllowed.includes('refs');
  const activePanel =
    (panel === 'changes' && !inspect) ||
    (panel === 'index' && !canIndex) ||
    (panel === 'refs' && !canRefs)
      ? 'diff'
      : panel;
  const inspectAvailable = Boolean(inspect);
  const diffTabRef = useRef<HTMLButtonElement>(null);
  const lastDialogFocusRef = useRef<Element | null>(null);
  const prevTabs = useRef({ inspectAvailable, canIndex, canRefs });
  useEffect(() => {
    if (activePanel !== panel) setPanel(activePanel);
  }, [panel, activePanel]);
  const focusResultOnCommit = useRef(false);
  const retryButtonRef = useRef<HTMLButtonElement>(null);
  const statusResultRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const host =
      statusResultRef.current?.closest('[role="dialog"]') ??
      statusResultRef.current?.getRootNode();
    if (!host) return;
    const record = (event: Event) => {
      if (event.target && (event.target as Node).nodeType === 1)
        lastDialogFocusRef.current = event.target as Element;
    };
    host.addEventListener('focusin', record, true);
    return () => host.removeEventListener('focusin', record, true);
  }, [snapshot]);
  useEffect(() => {
    const dropped =
      (prevTabs.current.inspectAvailable && !inspectAvailable) ||
      (prevTabs.current.canIndex && !canIndex) ||
      (prevTabs.current.canRefs && !canRefs);
    prevTabs.current = { inspectAvailable, canIndex, canRefs };
    if (!dropped) return;
    const last = lastDialogFocusRef.current;
    if (!last || (last.isConnected && !last.closest('[hidden]'))) return;
    queueMicrotask(() => {
      const button = diffTabRef.current;
      if (
        (last.isConnected && !last.closest('[hidden]')) ||
        !button?.isConnected
      )
        return;
      const dialog = button.closest('[role="dialog"]');
      if (!dialog) return;
      const root = dialog.getRootNode();
      const active =
        root instanceof Document || root instanceof ShadowRoot
          ? root.activeElement
          : null;
      if (
        active === dialog ||
        (active !== null && dialog.contains(active)) ||
        isFocusUnclaimed(root)
      )
        button.focus();
    });
  }, [inspectAvailable, canIndex, canRefs]);
  useEffect(() => {
    const controller = new AbortController();
    setStatusLoading(true);
    read({ operation: 'status' }, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        const retry = retryButtonRef.current;
        focusResultOnCommit.current =
          retry !== null && getShadowAwareActiveElement(retry) === retry;
        setStatusLoading(false);
        if (result.operation !== 'status') {
          setSnapshot({ read });
        } else {
          lastDetachedRef.current = {
            read,
            detached: result.data.detached,
          };
          setSnapshot({ read, revision: statusRetry, status: result.data });
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          focusResultOnCommit.current = false;
          setStatusLoading(false);
          setSnapshot({
            read,
            notRepo:
              typeof error === 'object' &&
              error !== null &&
              (error as { status?: unknown }).status === 409 &&
              (error as { code?: unknown }).code ===
                'workspace_git_not_repository',
          });
        }
      });
    return () => controller.abort();
  }, [read, statusRetry]);
  useEffect(() => {
    if (focusResultOnCommit.current) {
      focusResultOnCommit.current = false;
      statusResultRef.current?.focus();
    }
  }, [snapshot]);
  if (snapshot?.read !== read)
    return <p role="status">{t('gitDiff.loading')}</p>;
  const { status } = snapshot;
  const editing = activePanel === 'index' || activePanel === 'refs';
  if (!status?.branch && !editing && !activated.index && !activated.refs) {
    return snapshot?.notRepo ? (
      <p>{t('changeOverview.notGit')}</p>
    ) : (
      <div className="space-y-2">
        <p role="alert">{t('gitDiff.unavailable')}</p>
        <Button
          ref={retryButtonRef}
          variant="outline"
          className="aria-disabled:opacity-50"
          aria-disabled={statusLoading || undefined}
          onClick={() => {
            if (statusLoading) return;
            setStatusRetry((n) => n + 1);
          }}
        >
          {t(statusLoading ? 'gitDiff.loading' : 'common.retry')}
        </Button>
      </div>
    );
  }
  const branch = sanitizeControlChars(status?.branch ?? '');
  return (
    <div
      ref={statusResultRef}
      tabIndex={-1}
      className="min-h-0 space-y-3 overflow-y-auto [overflow-wrap:anywhere] tabular-nums"
    >
      {(['index', 'refs'] as const)
        .filter((scope) => revokedScopes[scope])
        .map((scope) => (
          <div
            key={scope}
            role="alert"
            className="space-y-2 rounded-lg border bg-muted/50 p-3"
          >
            <p>
              {t(scope === 'index' ? 'managed.gitIndex' : 'managed.gitRefs')} —{' '}
              {t('managed.gitRevoked')}
            </p>
            <Button
              ref={(element) => {
                recheckButtons.current[scope] = element;
              }}
              type="button"
              variant="outline"
              aria-label={`${t('managed.gitRecheck')}: ${t(scope === 'index' ? 'managed.gitIndex' : 'managed.gitRefs')}`}
              disabled={
                rechecking !== null ||
                !baseAllowed.includes(scope === 'index' ? 'preview' : 'refs')
              }
              onClick={() => void recheckScope(scope)}
            >
              {t(
                rechecking === scope ? 'gitDiff.loading' : 'managed.gitRecheck',
              )}
            </Button>
          </div>
        ))}
      {!status ? (
        <div className="space-y-2">
          <p role="alert">{t('gitDiff.unavailable')}</p>
          <Button
            ref={retryButtonRef}
            variant="outline"
            className="aria-disabled:opacity-50"
            aria-disabled={statusLoading || undefined}
            onClick={() => {
              if (!statusLoading) setStatusRetry((n) => n + 1);
            }}
          >
            {t(statusLoading ? 'gitDiff.loading' : 'common.retry')}
          </Button>
        </div>
      ) : (
        <>
          <div className="font-medium">
            {status.detached
              ? `${t('git.detached')}: ${branch}`
              : t('git.currentBranch', { branch })}
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground">
            {(['staged', 'unstaged', 'untracked', 'conflicted'] as const).map(
              (name) => (
                <span key={name}>
                  {t(`git.${name}`, { count: status[name] })}
                </span>
              ),
            )}
          </div>
          {!status.hasHead && <p>{t('gitLog.empty')}</p>}
        </>
      )}
      {(status?.hasHead || editing || activated.index || activated.refs) && (
        <div className="flex flex-wrap gap-1">
          {(
            [
              ['diff', 'gitDiff.title'],
              ['log', 'gitLog.title'],
              ['changes', 'managed.gitChanges.title'],
              ['index', 'managed.gitIndex'],
              ['refs', 'managed.gitRefs'],
            ] as const
          ).map(([name, label]) =>
            (name === 'changes' && !inspect) ||
            (name === 'index' && !canIndex) ||
            (name === 'refs' && !canRefs) ? null : (
              <Button
                key={name}
                ref={
                  name === 'diff'
                    ? diffTabRef
                    : name === 'index'
                      ? indexTabRef
                      : name === 'refs'
                        ? refsTabRef
                        : undefined
                }
                variant={activePanel === name ? 'secondary' : 'ghost'}
                aria-pressed={activePanel === name}
                onClick={() => {
                  if (name === 'index' || name === 'refs')
                    setActivated((prev) => ({ ...prev, [name]: true }));
                  setPanel(name);
                }}
              >
                {t(label)}
              </Button>
            ),
          )}
        </div>
      )}
      {(activated.index || activePanel === 'index') && (
        <div hidden={activePanel !== 'index' || !canIndex}>
          <CommitChanges
            locator={target}
            call={call}
            active={activePanel === 'index'}
            gitOperations={baseAllowed}
            unavailable={status ? !status.hasHead : false}
          />
        </div>
      )}
      {(activated.refs || activePanel === 'refs') && (
        <div hidden={activePanel !== 'refs' || !canRefs}>
          <BranchesRemotes
            locator={target}
            call={call}
            active={activePanel === 'refs'}
            gitOperations={baseAllowed}
            unavailable={status ? !status.hasHead : false}
            switchDisabled={
              !status ||
              snapshot.revision !== statusRetry ||
              status.detached ||
              [
                status.staged,
                status.unstaged,
                status.untracked,
                status.conflicted,
              ].some((count) => count !== 0)
            }
          />
        </div>
      )}
      {activePanel !== 'index' &&
        activePanel !== 'refs' &&
        status?.hasHead &&
        (activePanel === 'changes' && inspect && inspectTree ? (
          <SessionChanges
            key={JSON.stringify([
              inspectTree.id,
              inspectTree.revision,
              inspectTree.baseCommit,
            ])}
            locator={inspectTree}
            call={inspect}
          />
        ) : (
          <GitPanel
            key={activePanel}
            read={read}
            history={activePanel === 'log'}
          />
        ))}
    </div>
  );
}

type HistoryEntry = Extract<
  Result,
  { operation: 'log' }
>['data']['entries'][number];

const HistoryRow = memo(function HistoryRow({
  entry,
  rowRef,
}: {
  entry: HistoryEntry;
  rowRef?: Ref<HTMLLIElement>;
}) {
  return (
    <li
      ref={rowRef}
      tabIndex={-1}
      className="py-2 focus-visible:-outline-offset-2"
    >
      <div>{sanitizeControlChars(entry.subject)}</div>
      <div className="text-xs text-muted-foreground">
        <code>{sanitizeControlChars(entry.shortSha)}</code> ·{' '}
        {sanitizeControlChars(entry.authorName)} ·{' '}
        {new Date(entry.authorDate * 1000).toLocaleString()}
      </div>
    </li>
  );
});

function GitPanel({ read, history }: { read: ReadGit; history: boolean }) {
  const { t } = useI18n();
  const [pageRequest, setPageRequest] = useState({ skip: 0 });
  const [result, setResult] = useState<Result>();
  const [failed, setFailed] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [path, setPath] = useState<string>();
  const moreButton = useRef<HTMLButtonElement>(null);
  const retryButton = useRef<HTMLButtonElement>(null);
  const pageStart = useRef<HTMLElement>(null);
  const setPageStart = useCallback((node: HTMLElement | null) => {
    pageStart.current = node;
  }, []);
  const focusPage = useRef(false);

  useLayoutEffect(() => {
    if (focusPage.current) {
      focusPage.current = false;
      pageStart.current?.focus();
    }
  }, [result]);

  useEffect(() => {
    const controller = new AbortController();
    const query: Query = history
      ? { operation: 'log', skip: pageRequest.skip, limit: 50 }
      : { operation: 'diff' };
    read(query, controller.signal)
      .then((page) => {
        if (controller.signal.aborted) return;
        if (
          page.operation !== query.operation ||
          (pageRequest.skip > 0 &&
            page.operation === 'log' &&
            !page.data.available)
        ) {
          setRetrying(false);
          setFailed(true);
          return;
        }
        focusPage.current =
          moreButton.current?.matches(':focus') ||
          retryButton.current?.matches(':focus') ||
          false;
        setFailed(false);
        setRetrying(false);
        setResult((previous) => {
          if (
            page.operation === 'log' &&
            previous?.operation === 'log' &&
            page.data.available
          ) {
            return {
              operation: 'log',
              data: {
                ...page.data,
                entries: [...previous.data.entries, ...page.data.entries],
              },
            };
          }
          return page;
        });
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setRetrying(false);
          setFailed(true);
        }
      });
    return () => controller.abort();
  }, [read, history, pageRequest]);
  if (failed && !result) {
    return (
      <div className="space-y-2">
        <p role="alert">{t(history ? 'gitLog.error' : 'gitDiff.error')}</p>
        <Button
          ref={retryButton}
          variant="outline"
          aria-disabled={retrying}
          onClick={() => {
            if (retrying) return;
            setRetrying(true);
            setPageRequest({ skip: 0 });
          }}
        >
          {t(
            retrying
              ? history
                ? 'gitLog.loading'
                : 'gitDiff.loading'
              : 'common.retry',
          )}
        </Button>
      </div>
    );
  }
  if (!result)
    return (
      <p role="status">{t(history ? 'gitLog.loading' : 'gitDiff.loading')}</p>
    );
  if (result.operation === 'log') {
    const { available, entries, hasMore } = result.data;
    const loading = !failed && pageRequest.skip === entries.length;
    if (!available)
      return (
        <p
          ref={setPageStart}
          tabIndex={-1}
          className="focus-visible:-outline-offset-2"
        >
          {t('gitLog.unavailable')}
        </p>
      );
    if (!entries.length)
      return (
        <p
          ref={setPageStart}
          tabIndex={-1}
          className="focus-visible:-outline-offset-2"
        >
          {t('gitLog.empty')}
        </p>
      );
    const start = Math.min(pageRequest.skip, entries.length - 1);
    return (
      <>
        <ol className="divide-y">
          {entries.map((entry, index) => (
            <HistoryRow
              key={`${entry.sha}:${index}`}
              entry={entry}
              rowRef={index === start ? setPageStart : undefined}
            />
          ))}
        </ol>
        {failed && <p role="alert">{t('gitLog.error')}</p>}
        {hasMore &&
          (entries.length > 10000 ? (
            <p role="note">{t('managed.truncated')}</p>
          ) : (
            <Button
              ref={moreButton}
              variant="outline"
              aria-disabled={loading}
              onClick={() => {
                if (loading) return;
                setFailed(false);
                setPageRequest({ skip: entries.length });
              }}
            >
              {t(
                failed
                  ? 'common.retry'
                  : loading
                    ? 'gitLog.loadingMore'
                    : 'gitLog.loadMore',
              )}
            </Button>
          ))}
      </>
    );
  }
  if (result.operation !== 'diff') return null;
  const {
    available,
    files,
    filesCount,
    linesAdded,
    linesRemoved,
    hiddenCount,
  } = result.data;
  if (!available)
    return (
      <p
        ref={setPageStart}
        tabIndex={-1}
        className="focus-visible:-outline-offset-2"
      >
        {t('gitDiff.unavailable')}
      </p>
    );
  if (!filesCount)
    return (
      <p
        ref={setPageStart}
        tabIndex={-1}
        className="focus-visible:-outline-offset-2"
      >
        {t('gitDiff.empty')}
      </p>
    );
  const firstExpandable = files.findIndex((file) => !file.isBinary);
  return (
    <>
      <p
        ref={files.length === 0 ? setPageStart : undefined}
        tabIndex={files.length === 0 ? -1 : undefined}
        className={
          files.length === 0 ? 'focus-visible:-outline-offset-2' : undefined
        }
      >
        {t('gitDiff.summary', {
          count: filesCount,
          added: linesAdded,
          removed: linesRemoved,
        })}
      </p>
      <ul className="divide-y">
        {files.map((file, index) => {
          const expanded = path === file.path;
          const focusRow = firstExpandable === -1 && index === 0;
          return (
            <li
              key={file.path}
              ref={focusRow ? setPageStart : undefined}
              tabIndex={focusRow ? -1 : undefined}
              className={
                focusRow ? 'focus-visible:-outline-offset-2' : undefined
              }
            >
              <button
                ref={index === firstExpandable ? setPageStart : undefined}
                type="button"
                className="flex w-full flex-wrap items-center gap-2 rounded-sm px-1 py-2 text-start enabled:hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                disabled={file.isBinary}
                aria-expanded={file.isBinary ? undefined : expanded}
                onClick={() => setPath(expanded ? undefined : file.path)}
              >
                <bdi className="min-w-0 flex-1 basis-40 font-mono text-xs">
                  {file.oldPath && `${escapeLiteralPath(file.oldPath)} → `}
                  {escapeLiteralPath(file.path)}
                </bdi>
                <span className="ms-auto flex shrink-0 items-center gap-2">
                  {file.isUntracked && <span>{t('gitDiff.untracked')}</span>}
                  {file.isDeleted && <span>{t('gitDiff.deleted')}</span>}
                  <span>
                    {file.isBinary
                      ? t('gitDiff.binary')
                      : `+${file.truncated ? '≥' : ''}${file.added ?? 0} −${file.removed ?? 0}`}
                  </span>
                </span>
              </button>
              {file.truncated && <p role="note">{t('gitDiff.truncated')}</p>}
              {expanded && <FileDiff read={read} path={file.path} />}
            </li>
          );
        })}
      </ul>
      {hiddenCount > 0 && (
        <p role="note">{t('gitDiff.hidden', { count: hiddenCount })}</p>
      )}
    </>
  );
}

function FileDiff({ read, path }: { read: ReadGit; path: string }) {
  const { t } = useI18n();
  const [diff, setDiff] = useState<
    Extract<Result, { operation: 'diffFile' }>['data'] | null
  >();
  useEffect(() => {
    const controller = new AbortController();
    read({ operation: 'diffFile', path }, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        if (result.operation !== 'diffFile' || result.data.path !== path) {
          setDiff(null);
          return;
        }
        setDiff({
          ...result.data,
          hunks: result.data.hunks.map((hunk) => ({
            ...hunk,
            lines: hunk.lines.map(sanitizeControlChars),
          })),
        });
      })
      .catch(() => {
        if (!controller.signal.aborted) setDiff(null);
      });
    return () => controller.abort();
  }, [read, path]);
  if (diff === null) return <p role="alert">{t('gitDiff.fileError')}</p>;
  if (!diff) return <p role="status">{t('gitDiff.loading')}</p>;
  return (
    <div className="overflow-x-auto" dir="ltr">
      {diff.available && diff.hunks.length ? (
        <GitDiffHunks path={path} hunks={diff.hunks} />
      ) : (
        t('gitDiff.noDiff')
      )}
      {diff.truncated && <p role="note">{t('gitDiff.truncated')}</p>}
    </div>
  );
}
