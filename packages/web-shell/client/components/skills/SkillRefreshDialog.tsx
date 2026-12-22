/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import { AlertCircleIcon, CheckCircle2Icon, RefreshCwIcon } from 'lucide-react';
import type {
  DaemonSkillSourceMetadata,
  DaemonSkillSourceRefreshResult,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { extractErrorDetail } from '../../utils/errorDetail';
import { Alert, AlertDescription } from '../ui/alert';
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
import { Spinner } from '../ui/spinner';

export interface SkillRefreshDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  skillName: string;
  source: DaemonSkillSourceMetadata;
  hasUnsavedChanges: boolean;
  onRefresh: () => Promise<DaemonSkillSourceRefreshResult>;
}

function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString();
}

export function SkillRefreshDialog({
  open,
  onOpenChange,
  skillName,
  source,
  hasUnsavedChanges,
  onRefresh,
}: SkillRefreshDialogProps) {
  const { t } = useI18n();
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<DaemonSkillSourceRefreshResult | null>(
    null,
  );

  useEffect(() => {
    if (!open) return;
    setError(null);
    setResult(null);
  }, [open, skillName]);

  async function handleRefresh(): Promise<void> {
    if (refreshing) return;
    setRefreshing(true);
    setError(null);
    try {
      const response = await onRefresh();
      setResult(response);
    } catch (refreshError) {
      setError(extractErrorDetail(refreshError) ?? t('skills.refresh.failed'));
    } finally {
      setRefreshing(false);
    }
  }

  const lastUpdated = source.refreshedAt ?? source.installedAt;
  const totalChanges = result
    ? result.changes.added.length +
      result.changes.updated.length +
      result.changes.removed.length
    : 0;

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && refreshing) return;
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('skills.refresh.title')}</DialogTitle>
          <DialogDescription>
            {t('skills.refresh.description')}
          </DialogDescription>
        </DialogHeader>

        <div className="my-2 flex flex-col gap-3">
          <div className="rounded-lg border bg-muted/30 p-3 text-xs">
            <div className="font-medium text-foreground">
              {t('skills.refresh.sourceLabel')}
            </div>
            <div className="mt-1 break-all font-mono text-muted-foreground">
              {source.url}
            </div>
            <div className="mt-2 text-muted-foreground">
              {t('skills.refresh.lastUpdated')}: {formatTimestamp(lastUpdated)}
            </div>
          </div>

          {hasUnsavedChanges && !result ? (
            <Alert variant="destructive">
              <AlertCircleIcon />
              <AlertDescription>
                {t('skills.refresh.unsavedWarning')}
              </AlertDescription>
            </Alert>
          ) : null}

          {error ? (
            <Alert variant="destructive">
              <AlertCircleIcon />
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}

          {result ? (
            <div className="flex flex-col gap-2 rounded-lg border bg-muted/20 p-3 text-xs">
              <div className="flex items-center gap-1.5 font-medium text-foreground">
                <CheckCircle2Icon className="size-4 text-primary" />
                <span>
                  {totalChanges === 0
                    ? t('skills.refresh.upToDate')
                    : t('skills.refresh.summary', {
                        added: result.changes.added.length,
                        updated: result.changes.updated.length,
                        removed: result.changes.removed.length,
                        unchanged: result.changes.unchanged,
                      })}
                </span>
              </div>

              {result.changes.added.length > 0 ? (
                <div className="flex flex-col gap-1">
                  <Badge variant="secondary" className="w-fit text-xs">
                    {t('skills.refresh.added')} ({result.changes.added.length})
                  </Badge>
                  <ul className="max-h-24 space-y-0.5 overflow-y-auto font-mono text-muted-foreground">
                    {result.changes.added.map((filePath) => (
                      <li key={`add:${filePath}`} className="truncate">
                        + {filePath}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {result.changes.updated.length > 0 ? (
                <div className="flex flex-col gap-1">
                  <Badge variant="secondary" className="w-fit text-xs">
                    {t('skills.refresh.updated')} (
                    {result.changes.updated.length})
                  </Badge>
                  <ul className="max-h-24 space-y-0.5 overflow-y-auto font-mono text-muted-foreground">
                    {result.changes.updated.map((filePath) => (
                      <li key={`upd:${filePath}`} className="truncate">
                        ~ {filePath}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {result.changes.removed.length > 0 ? (
                <div className="flex flex-col gap-1">
                  <Badge variant="outline" className="w-fit text-xs">
                    {t('skills.refresh.removed')} (
                    {result.changes.removed.length})
                  </Badge>
                  <ul className="max-h-24 space-y-0.5 overflow-y-auto font-mono text-muted-foreground">
                    {result.changes.removed.map((filePath) => (
                      <li key={`rem:${filePath}`} className="truncate">
                        - {filePath}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        <DialogFooter>
          {result ? (
            <Button type="button" onClick={() => onOpenChange(false)}>
              {t('skills.refresh.done')}
            </Button>
          ) : (
            <>
              <Button
                type="button"
                variant="outline"
                disabled={refreshing}
                onClick={() => onOpenChange(false)}
              >
                {t('common.cancel')}
              </Button>
              <Button
                type="button"
                disabled={refreshing}
                onClick={() => void handleRefresh()}
              >
                {refreshing ? (
                  <Spinner data-icon="inline-start" />
                ) : (
                  <RefreshCwIcon data-icon="inline-start" />
                )}
                {refreshing
                  ? t('skills.refresh.refreshing')
                  : t('skills.refresh.submit')}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
