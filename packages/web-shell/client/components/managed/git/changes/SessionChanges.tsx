import { useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/i18n';
import { escapeLiteralPath } from '../../managed-workspace-git';

type Locator = { sessionId: string };
export type Request = Locator &
  ({ operation: 'changes' } | { operation: 'patch'; snapshot: string });
type Changes = {
  v: 1;
  baseCommit: string;
  head: string;
  snapshot: string;
  files: Array<{ path: string; oldPath?: string; status: string }>;
};
export type Result =
  | { operation: 'changes'; data: Changes }
  | { operation: 'patch'; data: { v: 1; patch: string } };
type Props = {
  locator: Locator & { baseCommit?: string };
  call: (request: Request, signal: AbortSignal) => Promise<Result>;
};

const hexOid = /^(?!0+$)(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const hexSnapshot = /^[a-f0-9]{64}$/;

function validFiles(files: Changes['files']) {
  const destinations = new Set<string>();
  function nonEmptyPath(path: unknown) {
    return typeof path === 'string' && path.length > 0;
  }
  return (
    Array.isArray(files) &&
    files.every((file) => {
      if (!file || typeof file !== 'object' || Array.isArray(file))
        return false;
      if (!nonEmptyPath(file.path) || destinations.has(file.path)) return false;
      destinations.add(file.path);
      if ('oldPath' in file)
        return (
          Object.keys(file).length === 3 &&
          (file.status === 'R' || file.status === 'binary') &&
          nonEmptyPath(file.oldPath)
        );
      return (
        Object.keys(file).length === 2 &&
        ['A', 'M', 'D', 'binary'].includes(file.status)
      );
    })
  );
}

function tooLarge(error: unknown) {
  return (
    error instanceof Error &&
    'code' in error &&
    error.code === 'workspace_git_too_large' &&
    'status' in error &&
    error.status === 409
  );
}

export function SessionChanges({
  locator: { sessionId, baseCommit },
  call,
}: Props) {
  const { t } = useI18n();
  const [data, setData] = useState<Changes>();
  const [error, setError] = useState<
    | 'managed.gitChanges.error'
    | 'managed.gitChanges.exportError'
    | 'managed.gitChanges.tooLarge'
  >();
  const [pending, setPending] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const [controller, setController] = useState<AbortController>();
  const callRef = useRef(call);
  const downloadToken = useRef<symbol | null>(null);
  useLayoutEffect(() => {
    callRef.current = call;
  }, [call]);
  useLayoutEffect(() => {
    const request = new AbortController();
    const { signal } = request;
    downloadToken.current = null;
    setController(request);
    setData(undefined);
    setError(undefined);
    setPending(true);
    void callRef
      .current({ sessionId, operation: 'changes' }, signal)
      .then((result) => {
        if (signal.aborted) return;
        if (
          result.operation === 'changes' &&
          Object.keys(result).length === 2 &&
          result.data.v === 1 &&
          Object.keys(result.data).length === 5 &&
          validFiles(result.data.files) &&
          typeof result.data.baseCommit === 'string' &&
          hexOid.test(result.data.baseCommit) &&
          (baseCommit === undefined || baseCommit === result.data.baseCommit) &&
          typeof result.data.head === 'string' &&
          hexOid.test(result.data.head) &&
          result.data.head.length === result.data.baseCommit.length &&
          typeof result.data.snapshot === 'string' &&
          hexSnapshot.test(result.data.snapshot)
        )
          setData(result.data);
        else setError('managed.gitChanges.error');
      })
      .catch((failure: unknown) => {
        if (!signal.aborted)
          setError(
            tooLarge(failure)
              ? 'managed.gitChanges.tooLarge'
              : 'managed.gitChanges.error',
          );
      })
      .finally(() => {
        if (!signal.aborted) setPending(false);
      });
    return () => {
      downloadToken.current = null;
      request.abort();
    };
  }, [sessionId, baseCommit, refresh]);

  const binary = data?.files.some((file) => file.status === 'binary');
  const downloadDisabled = Boolean(
    pending || error || !data?.files.length || binary,
  );

  async function download() {
    if (
      !controller ||
      controller.signal.aborted ||
      !data ||
      downloadDisabled ||
      downloadToken.current
    )
      return;
    const token = Symbol();
    downloadToken.current = token;
    const { signal } = controller;
    setPending(true);
    try {
      const result = await callRef.current(
        { sessionId, operation: 'patch', snapshot: data.snapshot },
        signal,
      );
      if (signal.aborted) return;
      if (
        result.operation !== 'patch' ||
        Object.keys(result).length !== 2 ||
        result.data.v !== 1 ||
        Object.keys(result.data).length !== 2 ||
        typeof result.data.patch !== 'string' ||
        !result.data.patch.trim() ||
        result.data.patch.includes('\0') ||
        /\p{Cs}/u.test(result.data.patch)
      ) {
        setError('managed.gitChanges.exportError');
        return;
      }
      const link = document.createElement('a');
      const url = URL.createObjectURL(
        new Blob([result.data.patch], { type: 'text/plain;charset=utf-8' }),
      );
      link.href = url;
      link.download = 'session.patch';
      try {
        link.click();
      } finally {
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch (failure) {
      if (!signal.aborted)
        setError(
          tooLarge(failure)
            ? 'managed.gitChanges.tooLarge'
            : 'managed.gitChanges.exportError',
        );
    } finally {
      if (downloadToken.current === token) downloadToken.current = null;
      if (!signal.aborted) setPending(false);
    }
  }
  return (
    <section
      aria-label={t('managed.gitChanges.title')}
      className="min-w-0 space-y-3 text-sm text-foreground"
    >
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          onClick={() => setRefresh((n) => n + 1)}
        >
          {t('common.refresh')}
        </Button>
        <Button
          type="button"
          aria-disabled={downloadDisabled}
          className="aria-disabled:opacity-50"
          onClick={() => void download()}
        >
          {t('managed.gitChanges.download')}
        </Button>
      </div>
      {error && <p role="alert">{t(error)}</p>}
      {(!error || data) && (
        <p role="status" className="text-muted-foreground">
          {pending
            ? t(data ? 'managed.gitChanges.preparing' : 'gitDiff.loading')
            : data?.files.length
              ? t('managed.gitChanges.summary', {
                  base: data.baseCommit.slice(0, 12),
                  count: data.files.length,
                })
              : t('managed.gitChanges.empty')}
        </p>
      )}
      {data && (
        <>
          {binary && <p>{t('managed.gitChanges.binary')}</p>}
          <ul>
            {data.files.map(({ path, oldPath, status }) => (
              <li key={path} className="flex gap-2 py-1">
                <span className="shrink-0 text-muted-foreground">{status}</span>
                <code className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">
                  {oldPath && (
                    <>
                      <bdi>{escapeLiteralPath(oldPath)}</bdi> →{' '}
                    </>
                  )}
                  <bdi>{escapeLiteralPath(path)}</bdi>
                </code>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
