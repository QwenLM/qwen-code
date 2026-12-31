import { useEffect, useRef, useState, type ReactNode } from 'react';
import { CheckIcon, DownloadIcon } from 'lucide-react';
import type { DaemonWorkspaceActions } from '@qwen-code/web-shell/daemon-react-sdk';
import { cn } from '@/lib/utils';
import { useI18n } from '../../i18n';
import { extractErrorDetail } from '../../utils/errorDetail';
import { Button } from '../ui/button';
import { downloadWorkspaceFile, workspaceFileName } from './artifactUtils';

const DOWNLOAD_CONFIRMED_MS = 1500;

type WorkspaceFileDownloadActions = Pick<
  DaemonWorkspaceActions,
  'readFileBytes' | 'stat'
>;

export function useWorkspaceFileDownload({
  workspacePath,
  workspaceActions,
  mimeType,
  formatError = extractErrorDetail,
  onError,
}: {
  workspacePath: string | undefined;
  workspaceActions: WorkspaceFileDownloadActions;
  mimeType?: string;
  formatError?: (reason: unknown) => string;
  onError?: (message: string | undefined) => void;
}) {
  const [downloading, setDownloading] = useState(false);
  const [downloaded, setDownloaded] = useState(false);
  const downloadingRef = useRef(false);
  const ownerRef = useRef<object | undefined>(undefined);
  const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const formatErrorRef = useRef(formatError);
  formatErrorRef.current = formatError;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const clearConfirmTimer = () => {
    if (confirmTimerRef.current !== undefined) {
      clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = undefined;
    }
  };

  useEffect(() => {
    const owner = {};
    ownerRef.current = owner;
    clearConfirmTimer();
    if (downloadingRef.current) {
      downloadingRef.current = false;
      setDownloading(false);
    }
    setDownloaded((prev) => (prev ? false : prev));
    onErrorRef.current?.(undefined);
    return () => {
      if (ownerRef.current === owner) {
        ownerRef.current = undefined;
      }
      clearConfirmTimer();
    };
  }, [workspaceActions, workspacePath]);

  const startDownload = () => {
    const owner = ownerRef.current;
    if (!owner || !workspacePath || downloadingRef.current) return;
    const isCancelled = () => ownerRef.current !== owner;
    clearConfirmTimer();
    downloadingRef.current = true;
    setDownloading(true);
    setDownloaded(false);
    onErrorRef.current?.(undefined);
    void downloadWorkspaceFile(
      workspaceActions,
      workspacePath,
      mimeType,
      isCancelled,
    )
      .then((saved) => {
        if (!saved || isCancelled()) return;
        setDownloaded(true);
        confirmTimerRef.current = setTimeout(() => {
          confirmTimerRef.current = undefined;
          if (!isCancelled()) {
            setDownloaded(false);
          }
        }, DOWNLOAD_CONFIRMED_MS);
      })
      .catch((reason: unknown) => {
        if (!isCancelled()) {
          onErrorRef.current?.(formatErrorRef.current(reason));
        }
      })
      .finally(() => {
        if (!isCancelled()) {
          downloadingRef.current = false;
          setDownloading(false);
        }
      });
  };

  return { downloading, downloaded, startDownload };
}

export function WorkspaceDownloadButton({
  workspacePath,
  workspaceActions,
  mimeType,
  className,
  variant = 'ghost',
  compactLabelOnMobile = false,
  onError,
}: {
  workspacePath: string;
  workspaceActions: WorkspaceFileDownloadActions;
  mimeType?: string;
  className?: string;
  variant?: 'ghost' | 'outline' | 'secondary';
  compactLabelOnMobile?: boolean;
  onError?: (message: string | undefined) => void;
}) {
  const { t } = useI18n();
  const { downloading, downloaded, startDownload } = useWorkspaceFileDownload({
    workspacePath,
    workspaceActions,
    mimeType,
    formatError: (reason) =>
      t('common.downloadFailed', { message: extractErrorDetail(reason) }),
    onError,
  });

  const filename = workspaceFileName(workspacePath) ?? workspacePath;
  const label = t('artifact.downloadFile', { name: filename });

  return (
    <Button
      type="button"
      variant={variant}
      size="sm"
      className={cn('[@media(any-pointer:coarse)]:h-8', className)}
      disabled={downloading}
      data-downloaded={downloaded ? 'true' : undefined}
      aria-label={label}
      title={compactLabelOnMobile ? label : undefined}
      onClick={startDownload}
    >
      {downloaded ? (
        <CheckIcon aria-hidden="true" />
      ) : (
        <DownloadIcon aria-hidden="true" />
      )}
      <span className={compactLabelOnMobile ? 'max-sm:sr-only' : undefined}>
        {t(downloading ? 'common.downloading' : 'common.download')}
      </span>
    </Button>
  );
}

export function WorkspaceFileDownloadFrame({
  workspacePath,
  workspaceActions,
  mimeType,
  children,
}: {
  workspacePath: string;
  workspaceActions: WorkspaceFileDownloadActions;
  mimeType?: string;
  children: ReactNode;
}) {
  const [downloadError, setDownloadError] = useState<string | undefined>();

  return (
    <div
      data-web-shell-workspace-download-frame
      className="flex h-full min-h-0 flex-col"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-2.5 py-1">
        <span
          className="min-w-0 truncate font-mono text-xs text-muted-foreground"
          title={workspacePath}
        >
          {workspacePath}
        </span>
        <WorkspaceDownloadButton
          workspacePath={workspacePath}
          workspaceActions={workspaceActions}
          mimeType={mimeType}
          className="shrink-0"
          onError={setDownloadError}
        />
      </div>
      {downloadError && (
        <p role="alert" className="shrink-0 px-3 py-2 text-sm text-destructive">
          {downloadError}
        </p>
      )}
      <div className="relative min-h-0 flex-1 overflow-auto">{children}</div>
    </div>
  );
}
