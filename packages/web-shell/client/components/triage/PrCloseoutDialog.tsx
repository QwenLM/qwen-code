/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangleIcon,
  ArchiveIcon,
  CheckCircle2Icon,
  GitBranchIcon,
  Loader2Icon,
  ShieldAlertIcon,
} from 'lucide-react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import {
  executePrCloseout,
  probePrCloseoutPreview,
  type PrCloseoutExecutionResult,
  type PrCloseoutPreview,
  type PrCloseoutStepOutcome,
} from './triage-actions';
import { sanitizeTriageText, type PrTriageEntry } from './triage-model';

export interface PrCloseoutDialogProps {
  entry: PrTriageEntry | null;
  lockedWorkspaceCwd?: string;
  onClose: () => void;
  onCompleted: (
    entry: PrTriageEntry,
    result: PrCloseoutExecutionResult,
  ) => void;
}

export function PrCloseoutDialog({
  entry,
  lockedWorkspaceCwd,
  onClose,
  onCompleted,
}: PrCloseoutDialogProps) {
  const { t } = useI18n();
  const workspace = useWorkspace();
  const [probing, setProbing] = useState(false);
  const [preview, setPreview] = useState<PrCloseoutPreview | null>(null);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<PrCloseoutExecutionResult | null>(null);
  const probeGenRef = useRef(0);
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  const entryRef = useRef(entry);
  entryRef.current = entry;
  const lockedCwdRef = useRef(lockedWorkspaceCwd);
  lockedCwdRef.current = lockedWorkspaceCwd;
  const entryKey = entry?.key ?? null;

  useEffect(() => {
    const gen = ++probeGenRef.current;
    setResult(null);
    setRunning(false);
    const currentEntry = entryRef.current;
    if (!entryKey || !currentEntry) {
      setPreview(null);
      setProbing(false);
      return;
    }
    setProbing(true);
    setPreview(null);
    void probePrCloseoutPreview({
      client: workspaceRef.current.client,
      capabilities: workspaceRef.current.capabilities,
      workspaces: workspaceRef.current.capabilities?.workspaces,
      lockedWorkspaceCwd: lockedCwdRef.current,
      entry: currentEntry,
    }).then((nextPreview) => {
      if (probeGenRef.current !== gen) return;
      setPreview(nextPreview);
      setProbing(false);
    });
  }, [entryKey]);

  const handleRun = async () => {
    if (!entry || !preview || running || result) return;
    setRunning(true);
    try {
      const outcome = await executePrCloseout({
        client: workspace.client,
        capabilities: workspace.capabilities,
        entry,
        preview,
      });
      setResult(outcome);
      onCompleted(entry, outcome);
    } finally {
      setRunning(false);
    }
  };

  const renderOutcomeBadge = (outcome: PrCloseoutStepOutcome) => {
    if (outcome.status === 'succeeded') {
      return (
        <Badge
          variant="outline"
          className="border-emerald-500/40 bg-emerald-500/12 text-emerald-800 dark:text-emerald-200"
        >
          <CheckCircle2Icon aria-hidden="true" />
          <span>{t('triage.closeout.statusSucceeded')}</span>
        </Badge>
      );
    }
    if (outcome.status === 'failed') {
      return (
        <Badge variant="destructive">
          <AlertTriangleIcon aria-hidden="true" />
          <span>{t('triage.closeout.statusFailed')}</span>
        </Badge>
      );
    }
    return (
      <Badge variant="secondary">
        <span>{t('triage.closeout.statusSkipped')}</span>
      </Badge>
    );
  };

  const formatArchivePreview = (current: PrCloseoutPreview): string => {
    if (current.archive.state === 'already_archived') {
      return t('triage.closeout.stepArchiveAlready');
    }
    if (current.archive.state === 'unsupported') {
      return t('triage.closeout.stepArchiveUnsupported');
    }
    return t('triage.closeout.stepArchiveReady', {
      session: entry?.sessionTitle || t('triage.attention.untitledSession'),
    });
  };

  const formatWorktreePreview = (current: PrCloseoutPreview): string => {
    const wt = current.worktree;
    switch (wt.state) {
      case 'no_worktree':
        return t('triage.closeout.stepWorktreeNone');
      case 'already_removed':
        return t('triage.closeout.stepWorktreeAlreadyRemoved');
      case 'removable_clean':
        return t('triage.closeout.stepWorktreeClean', {
          path: sanitizeTriageText(wt.path),
        });
      case 'skipped_dirty':
        return t('triage.closeout.stepWorktreeDirty', {
          count: wt.dirtyCount,
          path: sanitizeTriageText(wt.path),
        });
      case 'skipped_locked':
        return t('triage.closeout.stepWorktreeLocked', {
          path: sanitizeTriageText(wt.path),
        });
      case 'skipped_protected':
        return t('triage.closeout.stepWorktreeProtected', {
          path: sanitizeTriageText(wt.path),
        });
      case 'skipped_status_unknown':
        return t('triage.closeout.stepWorktreeStatusUnknown', {
          path: sanitizeTriageText(wt.path),
        });
      case 'unsupported':
        return t('triage.closeout.stepWorktreeUnsupported');
    }
  };

  const formatOutcomeDetail = (outcome: PrCloseoutStepOutcome): string => {
    switch (outcome.code) {
      case 'archived':
        return t('triage.closeout.resultArchiveSucceeded');
      case 'already_archived':
        return t('triage.closeout.resultArchiveAlready');
      case 'archive_unsupported':
        return t('triage.closeout.stepArchiveUnsupported');
      case 'archive_failed':
        return t('triage.closeout.resultArchiveFailed', {
          reason: sanitizeTriageText(outcome.reason) || 'Unknown',
        });
      case 'worktree_removed':
        return t('triage.closeout.resultWorktreeRemoved');
      case 'worktree_dir_remains':
        return t('triage.closeout.resultWorktreeDirRemains');
      case 'worktree_no_worktree':
        return t('triage.closeout.stepWorktreeNone');
      case 'worktree_already_removed':
        return t('triage.closeout.stepWorktreeAlreadyRemoved');
      case 'worktree_skipped_dirty':
        return t('triage.closeout.stepWorktreeDirty', {
          count: outcome.dirtyCount ?? 0,
          path: sanitizeTriageText(outcome.path),
        });
      case 'worktree_skipped_locked':
        return t('triage.closeout.stepWorktreeLocked', {
          path: sanitizeTriageText(outcome.path),
        });
      case 'worktree_skipped_protected':
        return t('triage.closeout.stepWorktreeProtected', {
          path: sanitizeTriageText(outcome.path),
        });
      case 'worktree_skipped_status_unknown':
        return t('triage.closeout.stepWorktreeStatusUnknown', {
          path: sanitizeTriageText(outcome.path),
        });
      case 'worktree_unsupported':
        return t('triage.closeout.stepWorktreeUnsupported');
      case 'worktree_refused':
        return t('triage.closeout.resultWorktreeRefused', {
          reason: sanitizeTriageText(outcome.reason) || 'Refused',
        });
      case 'scope_blocked':
        return t('triage.closeout.scopeBlocked');
    }
  };

  const canRun = Boolean(
    preview &&
      !probing &&
      !preview.scopeBlocked &&
      !running &&
      !result &&
      (preview.archive.state === 'ready' ||
        preview.worktree.state === 'removable_clean'),
  );

  return (
    <Dialog
      open={entry !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !running) onClose();
      }}
    >
      <DialogContent data-testid="pr-closeout-dialog" className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {entry
              ? t('triage.closeout.title', { number: entry.pr.number })
              : ''}
          </DialogTitle>
          <DialogDescription>
            {t('triage.closeout.description')}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 py-2">
          {probing && (
            <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/40 p-3 text-sm text-muted-foreground">
              <Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
              <span>{t('triage.closeout.probing')}</span>
            </div>
          )}

          {preview?.scopeBlocked && (
            <div
              role="alert"
              data-testid="pr-closeout-scope-blocked"
              className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive"
            >
              <ShieldAlertIcon
                className="mt-0.5 size-4 shrink-0"
                aria-hidden="true"
              />
              <span>{t('triage.closeout.scopeBlocked')}</span>
            </div>
          )}

          {preview && !preview.scopeBlocked && (
            <>
              <div
                data-testid="pr-closeout-step-archive"
                className="space-y-1.5 rounded-lg border border-border bg-card p-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-sm font-medium text-foreground">
                    <ArchiveIcon
                      className="size-4 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <span>{t('triage.closeout.stepArchiveTitle')}</span>
                  </span>
                  {result && renderOutcomeBadge(result.archive)}
                </div>
                <p className="text-xs text-muted-foreground break-words">
                  {result
                    ? formatOutcomeDetail(result.archive)
                    : formatArchivePreview(preview)}
                </p>
              </div>

              <div
                data-testid="pr-closeout-step-worktree"
                className="space-y-1.5 rounded-lg border border-border bg-card p-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-sm font-medium text-foreground">
                    <GitBranchIcon
                      className="size-4 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <span>{t('triage.closeout.stepWorktreeTitle')}</span>
                  </span>
                  {result ? (
                    renderOutcomeBadge(result.worktree)
                  ) : preview.worktree.state === 'skipped_dirty' ? (
                    <Badge
                      variant="outline"
                      data-testid="pr-closeout-dirty-warning"
                      className="border-amber-500/40 bg-amber-500/12 text-amber-800 dark:text-amber-200"
                    >
                      <AlertTriangleIcon aria-hidden="true" />
                      <span>{t('triage.closeout.statusSkipped')}</span>
                    </Badge>
                  ) : null}
                </div>
                <p className="text-xs text-muted-foreground break-all">
                  {result
                    ? formatOutcomeDetail(result.worktree)
                    : formatWorktreePreview(preview)}
                </p>
              </div>
            </>
          )}
        </div>

        <DialogFooter className="gap-2 sm:gap-2">
          {result ? (
            <Button
              type="button"
              data-testid="pr-closeout-done-btn"
              onClick={onClose}
              className="min-h-[44px] h-auto px-4 py-2"
            >
              {t('triage.closeout.doneButton')}
            </Button>
          ) : (
            <>
              <Button
                type="button"
                variant="outline"
                disabled={running}
                onClick={onClose}
                className="min-h-[44px] h-auto px-4 py-2"
              >
                {t('triage.closeout.cancelButton')}
              </Button>
              <Button
                type="button"
                data-testid="pr-closeout-run-btn"
                disabled={!canRun}
                onClick={() => void handleRun()}
                className="min-h-[44px] h-auto px-4 py-2"
              >
                {running
                  ? t('triage.closeout.runningButton')
                  : t('triage.closeout.runButton')}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
