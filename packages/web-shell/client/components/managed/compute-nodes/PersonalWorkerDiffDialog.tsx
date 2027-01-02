/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { GitBranchIcon } from 'lucide-react';
import { useI18n } from '../../../i18n';
import {
  getShadowAwareActiveElement,
  isFocusUnclaimed,
} from '../../../utils/dom';
import {
  delegateOverlayEscape,
  isImeComposingEscape,
  isTopOverlay,
  useOverlayLayer,
} from '../../overlays/overlay-stack';
import { Button } from '../../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../../ui/dialog';
import { withWorkerTimeout } from './personal-worker-binding';
import {
  formatPersonalWorkerNodeStateLabel,
  type PersonalWorkerNodeState,
  type PersonalWorkerWorkspaceMeta,
} from './personal-worker-workspace-meta';
import {
  isWorkerGatewayClientError,
  type WorkerGatewayClient,
} from './worker-gateway-client';
import {
  useWorkerWorkspaceMessages,
  type WorkerWorkspaceMessages,
} from './worker-workspace-messages';

export type PersonalWorkerGitResult = Awaited<
  ReturnType<WorkerGatewayClient['readWorkspaceGit']>
>;

export type PersonalWorkerDiffState =
  | PersonalWorkerGitResult
  | 'failed'
  | 'notRepo';

export function formatPersonalWorkerGitUnavailable(
  nodeState: PersonalWorkerNodeState | undefined,
  copy: WorkerWorkspaceMessages,
  unavailableLabel: string,
): string {
  return nodeState && nodeState !== 'ONLINE'
    ? `${formatPersonalWorkerNodeStateLabel(nodeState, copy)} · ${unavailableLabel}`
    : unavailableLabel;
}

export function WorkerDiff({
  result,
  onRetry,
}: {
  result?: PersonalWorkerDiffState;
  onRetry: () => void;
}) {
  const { t } = useI18n();
  const copy = useWorkerWorkspaceMessages();
  if (result === 'notRepo') {
    return <p>{t('changeOverview.notGit')}</p>;
  }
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
  if (typeof result !== 'object') {
    return <p role="status">{t('gitDiff.loading')}</p>;
  }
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

export function PersonalWorkerDiffDialog({
  meta,
  label,
  legacyBinding,
  supported,
  readWorkspaceGit,
  modalRestoreFocusRef,
  onClose,
}: {
  meta: PersonalWorkerWorkspaceMeta;
  label: string;
  legacyBinding: boolean;
  supported: boolean | null;
  readWorkspaceGit?: WorkerGatewayClient['readWorkspaceGit'];
  modalRestoreFocusRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const copy = useWorkerWorkspaceMessages();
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

  const { workspaceId, canonicalRoot, nodeState } = meta;
  const git =
    supported === true &&
    canonicalRoot &&
    !legacyBinding &&
    nodeState === 'ONLINE'
      ? readWorkspaceGit
      : undefined;
  const [upgradeRequired, setUpgradeRequired] = useState(false);
  const [diff, setDiff] = useState<PersonalWorkerDiffState>();
  const [retryNonce, setRetryNonce] = useState(0);

  useEffect(() => {
    setUpgradeRequired(false);
    setDiff(undefined);
    if (!git) return;
    const controller = new AbortController();
    void withWorkerTimeout(controller.signal, (signal) =>
      git(workspaceId, 'diff', signal),
    ).then(
      (result) => {
        if (!controller.signal.aborted) setDiff(result);
      },
      (failure: unknown) => {
        if (controller.signal.aborted) return;
        if (isWorkerGatewayClientError(failure) && failure.status === 501) {
          setUpgradeRequired(true);
          setDiff(undefined);
        } else if (
          isWorkerGatewayClientError(failure) &&
          failure.status === 409 &&
          failure.code === 'workspace_git_not_repository'
        ) {
          setDiff('notRepo');
        } else {
          setDiff('failed');
        }
      },
    );
    return () => controller.abort();
  }, [git, workspaceId, retryNonce]);

  const upgrade = legacyBinding || upgradeRequired;
  const unavailable = formatPersonalWorkerGitUnavailable(
    nodeState,
    copy,
    t('gitDiff.unavailable'),
  );
  const title = `${t('sidebar.workspaceDiff')} · ${t('sidebar.workspaceReadOnly')}`;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) closeDialog();
      }}
    >
      <DialogContent
        className="sm:max-w-3xl"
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
            target.focus({ preventScroll: true });
          }
        }}
      >
        <DialogTitle className="pe-8">{title}</DialogTitle>
        <DialogDescription className="[overflow-wrap:anywhere]">
          {canonicalRoot ? (
            <>
              {label} · <bdi dir="ltr">{canonicalRoot}</bdi>
            </>
          ) : (
            label
          )}
        </DialogDescription>
        {upgrade ? (
          <p>{copy.upgradeWorker}</p>
        ) : !git ? (
          <p>{unavailable}</p>
        ) : (
          <WorkerDiff
            result={diff}
            onRetry={() => {
              setDiff(undefined);
              setRetryNonce((value) => value + 1);
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
