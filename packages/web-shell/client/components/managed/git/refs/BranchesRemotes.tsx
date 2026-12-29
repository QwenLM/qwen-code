/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import { isFocusUnclaimed } from '@/utils/dom';
import { randomUUID } from '@/utils/random-uuid';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogFooter,
} from '@/components/ui/alert-dialog';
import { sanitizeControlChars } from '@/components/messages/toolFormatting';
import { useI18n } from '@/i18n';

export type Locator =
  | { sessionId: string }
  | { workspaceId: string; cwdRelative: string };
type Change = { name: string } & (
  | { operation: 'createBranch' | 'switchBranch' | 'removeRemote' }
  | { operation: 'addRemote' | 'setRemote'; url: string }
);
type Guard = {
  requestId: string;
  target: string;
  expectedHead: string;
  refsVersion: string;
};
export type Request = Locator & ({ operation: 'refs' } | (Guard & Change));
type Snapshot = {
  v: 1;
  target: string;
  head: string;
  refsVersion: string;
  branches: Array<{
    name: string;
    oid: string;
    current: boolean;
    occupied: boolean;
    upstream?: string;
    ahead?: number;
    behind?: number;
  }>;
  remotes: Array<{ name: string; url?: string }>;
};
export type Result =
  | { operation: 'refs'; data: Snapshot }
  | { operation: Change['operation']; data: { v: 1; head: string } };
type Props = {
  locator: Locator;
  gitOperations: readonly string[];
  switchDisabled?: boolean;
  unavailable?: boolean;
  active?: boolean;
  call: (
    request: Request,
    signal: AbortSignal,
  ) => Promise<Result | import('../index/CommitChanges').Result>;
};

export function BranchesRemotes(props: Props) {
  return <Panel key={JSON.stringify(props.locator)} {...props} />;
}

// Matches WorkspaceGitHttp's branch mutation grammar (not POST /session's looser rule).
function validBranch(name: string) {
  return (
    /^[a-zA-Z0-9_][a-zA-Z0-9_./-]{0,199}$/.test(name) &&
    name !== 'HEAD' &&
    !name.includes('..') &&
    !name.endsWith('.') &&
    name
      .split('/')
      .every((part) => part && !part.startsWith('.') && !part.endsWith('.lock'))
  );
}

function isValidRemoteName(name: string) {
  return /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/.test(name);
}

function isValidRemoteUrl(url: string) {
  return /^https:\/\/github\.com\/(?![^/]*--)[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,99}$/.test(
    url,
  );
}

export function isValidRefsSnapshot(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const s = data as Partial<Snapshot>;
  if (
    s.v !== 1 ||
    typeof s.target !== 'string' ||
    !s.target ||
    typeof s.refsVersion !== 'string' ||
    !s.refsVersion ||
    typeof s.head !== 'string' ||
    !s.head ||
    !Array.isArray(s.branches) ||
    !Array.isArray(s.remotes)
  )
    return false;
  if (
    new Set(s.branches.map((b) => b?.name)).size !== s.branches.length ||
    new Set(s.remotes.map((r) => r?.name)).size !== s.remotes.length
  )
    return false;
  return (
    s.branches.every(
      (b) =>
        !!b &&
        typeof b.name === 'string' &&
        typeof b.oid === 'string' &&
        typeof b.current === 'boolean' &&
        typeof b.occupied === 'boolean' &&
        (b.upstream === undefined || typeof b.upstream === 'string') &&
        (b.ahead === undefined ||
          (Number.isSafeInteger(b.ahead) && b.ahead >= 0)) &&
        (b.behind === undefined ||
          (Number.isSafeInteger(b.behind) && b.behind >= 0)),
    ) &&
    s.remotes.every(
      (r) =>
        !!r &&
        typeof r.name === 'string' &&
        (r.url === undefined || typeof r.url === 'string'),
    )
  );
}

function Panel({
  locator,
  call,
  gitOperations,
  switchDisabled,
  unavailable,
  active = true,
}: Props) {
  const { t, language } = useI18n();
  const [retry, setRetry] = useState<Exclude<Request, { operation: 'refs' }>>();
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState(false);
  const [openConfirm, setOpenConfirm] = useState<{
    label: string;
    change: Change;
  }>();
  const triggerButton = useRef<HTMLButtonElement | null>(null);
  const currentOperations = useRef(gitOperations);
  currentOperations.current = gitOperations;
  const [branch, setBranch] = useState('');
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const pending = useRef<AbortController | null>(null);
  const lastTarget = useRef<string | undefined>(undefined);
  const refresh = useRef<HTMLButtonElement>(null);
  const confirmed = useRef(false);

  const focusRefreshIfUnclaimed = () => {
    const button = refresh.current;
    if (!button || !button.isConnected || button.closest('[hidden]')) return;
    const root = button.getRootNode();
    const active =
      root instanceof Document || root instanceof ShadowRoot
        ? root.activeElement
        : null;
    if (
      isFocusUnclaimed(root) ||
      (active !== null && active === button.closest('[role="dialog"]'))
    )
      button.focus();
  };

  const latest = useRef({ call, gitOperations });
  latest.current = { call, gitOperations };
  async function load(change?: Change) {
    if (pending.current || (!change && !gitOperations.includes('refs'))) return;
    const controller = new AbortController();
    pending.current = controller;
    const { signal } = controller;
    setBusy(true);
    setFailed(false);
    try {
      if (change) {
        const request = snapshot
          ? {
              ...locator,
              ...change,
              target: snapshot.target,
              expectedHead: snapshot.head,
              refsVersion: snapshot.refsVersion,
              requestId: randomUUID(),
            }
          : retry;
        if (!request || !gitOperations.includes(request.operation))
          throw new Error();
        setRetry(request);
        const result = await call(request, signal);
        if (signal.aborted) return;
        if (
          result.operation !== change.operation ||
          result.data.v !== 1 ||
          !result.data.head
        )
          throw new Error();
        setRetry(undefined);
        if (change.operation === 'createBranch') setBranch('');
        if ('url' in change) {
          setName('');
          setUrl('');
        }
      }
      if (!latest.current.gitOperations.includes('refs')) return;
      const reply = await latest.current.call(
        { ...locator, operation: 'refs' },
        signal,
      );
      if (reply.operation !== 'refs' || !isValidRefsSnapshot(reply.data))
        throw new Error();
      if (signal.aborted) return;
      setRetry(undefined);
      if (lastTarget.current !== reply.data.target) {
        setBranch('');
        setName('');
        setUrl('');
        lastTarget.current = reply.data.target;
      }
      setSnapshot(reply.data);
    } catch (error) {
      if (!signal.aborted) {
        setFailed(true);
        if (
          change &&
          error &&
          typeof error === 'object' &&
          'status' in error &&
          (error.status === 400 || error.status === 409)
        )
          setRetry(undefined);
        setOpenConfirm(undefined);
        setSnapshot(undefined);
      }
    } finally {
      if (!signal.aborted) {
        pending.current = null;
        setBusy(false);
      }
    }
  }

  const initialLoad = useRef(load);
  initialLoad.current = load;
  const refsGranted = gitOperations.includes('refs');
  useEffect(() => {
    if (unavailable || !refsGranted) setOpenConfirm(undefined);
  }, [unavailable, refsGranted]);
  useEffect(() => {
    void initialLoad.current();
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, []);
  const retryRef = useRef(retry);
  retryRef.current = retry;
  const wasGranted = useRef(refsGranted);
  useEffect(() => {
    if (refsGranted && !wasGranted.current && !retryRef.current)
      void initialLoad.current();
    wasGranted.current = refsGranted;
  }, [refsGranted]);
  const wasActive = useRef(active);
  useEffect(() => {
    if (!active) {
      wasActive.current = false;
      return;
    }
    if (!wasActive.current) {
      wasActive.current = true;
      if (!retryRef.current) void initialLoad.current();
    }
  }, [active]);

  const writable = snapshot?.branches.some((b) => b.current);
  const existing = snapshot?.remotes.some((r) => r.name === name);
  function confirmChange(label: string, change: Change, baseDisabled = false) {
    if (!gitOperations.includes(change.operation)) return null;
    const disabled =
      baseDisabled ||
      (change.operation === 'createBranch' ||
      change.operation === 'switchBranch'
        ? !validBranch(change.name)
        : !isValidRemoteName(change.name));
    return (
      <Button
        type="button"
        variant="outline"
        disabled={disabled}
        aria-label={
          change.operation === 'switchBranch'
            ? `${t('managed.gitRefs.switchTo')} ${sanitizeControlChars(change.name)}`
            : change.operation === 'removeRemote'
              ? `${label} ${sanitizeControlChars(change.name)}`
              : undefined
        }
        onClick={(event) => {
          if (!gitOperations.includes(change.operation)) return;
          triggerButton.current = event.currentTarget;
          confirmed.current = false;
          setOpenConfirm({ label, change });
        }}
      >
        {label}
      </Button>
    );
  }
  const openBaseDisabled =
    openConfirm === undefined
      ? true
      : openConfirm.change.operation === 'createBranch' ||
          openConfirm.change.operation === 'switchBranch'
        ? !validBranch(openConfirm.change.name) ||
          (openConfirm.change.operation === 'switchBranch' &&
            (switchDisabled || 'sessionId' in locator))
        : !isValidRemoteName(openConfirm.change.name) ||
          ('url' in openConfirm.change &&
            !isValidRemoteUrl(openConfirm.change.url));
  const openPermitted =
    openConfirm !== undefined &&
    gitOperations.includes(openConfirm.change.operation);
  if (!refsGranted) return null;
  return (
    <>
      <section
        aria-label={t('managed.gitRefs')}
        aria-busy={busy}
        className="grid min-w-0 gap-3 text-sm text-foreground"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-medium">{t('managed.gitRefs.branches')}</h3>
          <Button
            type="button"
            variant="outline"
            ref={refresh}
            aria-disabled={busy}
            onClick={() => void load()}
          >
            {t('common.refresh')}
          </Button>
        </div>
        {busy && <p role="status">{t('managed.gitRefs.updating')}</p>}
        {failed && <p role="alert">{t('managed.gitRefs.verifyFailed')}</p>}
        {failed && retry && gitOperations.includes(retry.operation) && (
          <Button
            onClick={() => {
              refresh.current?.focus();
              void load(retry);
            }}
          >
            {t('managed.gitRetry')}
          </Button>
        )}
        {snapshot && !unavailable && (
          <fieldset disabled={busy || !writable} className="grid min-w-0 gap-3">
            {!writable && <p>{t('managed.gitRefs.noAttachedHead')}</p>}
            {snapshot.branches.map((b) => (
              <div
                key={b.name}
                className="flex flex-wrap items-center justify-between gap-2"
              >
                <div className="min-w-0 break-all">
                  <strong>{sanitizeControlChars(b.name)}</strong>{' '}
                  <span className="text-muted-foreground">
                    {sanitizeControlChars(b.oid.slice(0, 8))}
                  </span>
                  <p className="tabular-nums text-muted-foreground">
                    {b.upstream
                      ? `${sanitizeControlChars(b.upstream)} · ${t('managed.gitRefs.ahead')} ${b.ahead ?? '—'} · ${t('managed.gitRefs.behind')} ${b.behind ?? '—'}`
                      : t('managed.gitRefs.noUpstream')}
                  </p>
                </div>
                {b.current ? (
                  t('managed.gitRefs.current')
                ) : b.occupied ? (
                  t('managed.gitRefs.inUse')
                ) : (
                  <div className="flex flex-col gap-1">
                    {confirmChange(
                      t('managed.gitRefs.switch'),
                      { operation: 'switchBranch', name: b.name },
                      switchDisabled || 'sessionId' in locator,
                    )}
                    {!validBranch(b.name) && (
                      <p className="text-xs text-muted-foreground">
                        {t('managed.gitRefs.nameUnsupported')}
                      </p>
                    )}
                  </div>
                )}
              </div>
            ))}
            {gitOperations.includes('createBranch') && (
              <div className="flex flex-wrap gap-2">
                <Input
                  aria-label={t('managed.gitRefs.newBranchAria')}
                  placeholder={t('managed.gitRefs.branchNamePlaceholder')}
                  className="flex-auto basis-40"
                  value={branch}
                  onChange={(e) => setBranch(e.target.value)}
                />
                {confirmChange(t('managed.gitRefs.createBranch'), {
                  operation: 'createBranch',
                  name: branch,
                })}
                {branch && !validBranch(branch) && (
                  <p className="w-full text-xs text-muted-foreground">
                    {t('managed.gitRefs.nameUnsupported')}
                  </p>
                )}
              </div>
            )}
            <h3 className="border-t pt-3 font-medium">
              {t('managed.gitRefs.remotes')}
            </h3>
            {!snapshot.remotes.length && (
              <p>{t('managed.gitRefs.noRemotes')}</p>
            )}
            {snapshot.remotes.map((r) => (
              <div
                key={r.name}
                className="flex flex-wrap items-center justify-between gap-2"
              >
                <div className="min-w-0 break-all">
                  <strong>{sanitizeControlChars(r.name)}</strong>
                  <p className="text-muted-foreground">
                    {r.url
                      ? sanitizeControlChars(r.url)
                      : t('managed.gitRefs.urlHidden')}
                  </p>
                </div>
                <div className="flex flex-col gap-1">
                  {confirmChange(t('managed.gitRefs.removeRemote'), {
                    operation: 'removeRemote',
                    name: r.name,
                  })}
                  {!isValidRemoteName(r.name) && (
                    <p className="text-xs text-muted-foreground">
                      {t('managed.gitRefs.nameUnsupported')}
                    </p>
                  )}
                </div>
              </div>
            ))}
            {(gitOperations.includes('addRemote') ||
              gitOperations.includes('setRemote')) && (
              <>
                <Input
                  aria-label={t('managed.gitRefs.remoteName')}
                  placeholder={t('managed.gitRefs.remoteNamePlaceholder')}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
                <Input
                  aria-label={t('managed.gitRefs.githubUrl')}
                  placeholder="https://github.com/owner/repo"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                />
                {confirmChange(
                  existing
                    ? t('managed.gitRefs.updateRemote')
                    : t('managed.gitRefs.addRemote'),
                  {
                    operation: existing ? 'setRemote' : 'addRemote',
                    name,
                    url,
                  },
                  !isValidRemoteUrl(url),
                )}
                {name && !isValidRemoteName(name) && (
                  <p className="w-full text-xs text-muted-foreground">
                    {t('managed.gitRefs.nameUnsupported')}
                  </p>
                )}
                {url && !isValidRemoteUrl(url) && (
                  <p className="w-full text-xs text-muted-foreground">
                    {t('managed.gitRefs.urlHelp')}
                  </p>
                )}
              </>
            )}
          </fieldset>
        )}
      </section>
      {openConfirm && (
        <AlertDialog
          open
          onOpenChange={(next) => {
            if (!next) setOpenConfirm(undefined);
          }}
        >
          <AlertDialogContent
            className="z-[calc(var(--web-shell-dialog-backdrop-z-index,50)+2)]"
            overlayProps={{
              className:
                'z-[calc(var(--web-shell-dialog-backdrop-z-index,50)+1)]',
            }}
            onCloseAutoFocus={(event) => {
              const wasConfirmed = confirmed.current;
              confirmed.current = false;
              const stillPermitted = currentOperations.current.includes(
                openConfirm.change.operation,
              );
              const trig = triggerButton.current;
              if (wasConfirmed || !stillPermitted) {
                event.preventDefault();
                focusRefreshIfUnclaimed();
                return;
              }
              if (
                trig &&
                trig.isConnected &&
                !trig.disabled &&
                !trig.closest('[hidden]')
              ) {
                event.preventDefault();
                trig.focus();
              } else {
                event.preventDefault();
                focusRefreshIfUnclaimed();
              }
            }}
          >
            <AlertDialogTitle>
              {openConfirm.label}
              {language === 'zh-CN' || language === 'zh-TW' || language === 'ja'
                ? '\uff1f'
                : '?'}
            </AlertDialogTitle>
            <AlertDialogDescription className="break-all">
              {sanitizeControlChars(openConfirm.change.name)}
              {'url' in openConfirm.change &&
                ` \u2192 ${sanitizeControlChars(openConfirm.change.url)}`}
            </AlertDialogDescription>
            <AlertDialogFooter>
              <AlertDialogCancel>{t('managed.gitCancel')}</AlertDialogCancel>
              <AlertDialogAction
                disabled={!openPermitted || openBaseDisabled || busy}
                onClick={(event) => {
                  if (
                    !currentOperations.current.includes(
                      openConfirm.change.operation,
                    ) ||
                    openBaseDisabled
                  ) {
                    event.preventDefault();
                    return;
                  }
                  confirmed.current = true;
                  void load(openConfirm.change);
                }}
              >
                {t('managed.gitConfirm')}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </>
  );
}
