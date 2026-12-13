import { useEffect, useRef, useState, type ReactNode } from 'react';
import { DownloadIcon } from 'lucide-react';
import type { DaemonWorkspaceActions } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { extractErrorDetail } from '../../utils/errorDetail';
import { Button } from '../ui/button';
import { downloadWorkspaceFile, workspaceFileName } from './artifactUtils';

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
  const downloadingRef = useRef(false);
  const ownerRef = useRef<object | undefined>(undefined);
  const formatErrorRef = useRef(formatError);
  formatErrorRef.current = formatError;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  useEffect(() => {
    const owner = {};
    ownerRef.current = owner;
    if (downloadingRef.current) {
      downloadingRef.current = false;
      setDownloading(false);
    }
    onErrorRef.current?.(undefined);
    return () => {
      if (ownerRef.current === owner) {
        ownerRef.current = undefined;
      }
    };
  }, [workspaceActions, workspacePath]);

  const startDownload = () => {
    const owner = ownerRef.current;
    if (!owner || !workspacePath || downloadingRef.current) return;
    const isCancelled = () => ownerRef.current !== owner;
    downloadingRef.current = true;
    setDownloading(true);
    onErrorRef.current?.(undefined);
    void downloadWorkspaceFile(
      workspaceActions,
      workspacePath,
      mimeType,
      isCancelled,
    )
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

  return { downloading, startDownload };
}

export function WorkspaceDownloadButton({
  workspacePath,
  workspaceActions,
  mimeType,
  className,
  variant = 'ghost',
  onError,
}: {
  workspacePath: string;
  workspaceActions: WorkspaceFileDownloadActions;
  mimeType?: string;
  className?: string;
  variant?: 'ghost' | 'outline' | 'secondary';
  onError?: (message: string | undefined) => void;
}) {
  const { t } = useI18n();
  const { downloading, startDownload } = useWorkspaceFileDownload({
    workspacePath,
    workspaceActions,
    mimeType,
    formatError: (reason) =>
      t('common.downloadFailed', { message: extractErrorDetail(reason) }),
    onError,
  });

  const filename = workspaceFileName(workspacePath) ?? workspacePath;

  return (
    <Button
      type="button"
      variant={variant}
      size="sm"
      className={className}
      disabled={downloading}
      aria-label={t('artifact.downloadFile', { name: filename })}
      onClick={startDownload}
    >
      <DownloadIcon aria-hidden="true" />
      {t(downloading ? 'common.downloading' : 'common.download')}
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
      <div className="flex shrink-0 items-center justify-end border-b border-border p-1">
        <WorkspaceDownloadButton
          workspacePath={workspacePath}
          workspaceActions={workspaceActions}
          mimeType={mimeType}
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
