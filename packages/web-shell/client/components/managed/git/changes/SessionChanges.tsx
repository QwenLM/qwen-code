import { useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';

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
  locator: Locator;
  call: (request: Request, signal: AbortSignal) => Promise<Result>;
};

const hexOid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const hexSnapshot = /^[a-f0-9]{64}$/;

export function SessionChanges({ locator: { sessionId }, call }: Props) {
  const [data, setData] = useState<Changes>();
  const [error, setError] = useState(false);
  const [exportError, setExportError] = useState(false);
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
    setError(false);
    setExportError(false);
    setPending(true);
    void callRef
      .current({ sessionId, operation: 'changes' }, signal)
      .then((result) => {
        if (signal.aborted) return;
        if (
          result.operation === 'changes' &&
          result.data.v === 1 &&
          Array.isArray(result.data.files) &&
          result.data.files.every(
            (file) =>
              typeof file.path === 'string' &&
              typeof file.status === 'string' &&
              (file.oldPath === undefined || typeof file.oldPath === 'string'),
          ) &&
          typeof result.data.baseCommit === 'string' &&
          hexOid.test(result.data.baseCommit) &&
          typeof result.data.head === 'string' &&
          hexOid.test(result.data.head) &&
          typeof result.data.snapshot === 'string' &&
          hexSnapshot.test(result.data.snapshot)
        )
          setData(result.data);
        else setError(true);
      })
      .catch(() => {
        if (!signal.aborted) setError(true);
      })
      .finally(() => {
        if (!signal.aborted) setPending(false);
      });
    return () => {
      downloadToken.current = null;
      request.abort();
    };
  }, [sessionId, refresh]);

  const binary = data?.files.some((file) => file.status === 'binary');
  const downloadDisabled = Boolean(
    pending || error || exportError || !data?.files.length || binary,
  );

  async function download() {
    if (!controller || !data || downloadDisabled || downloadToken.current)
      return;
    const token = Symbol();
    downloadToken.current = token;
    const { signal } = controller;
    setExportError(false);
    setPending(true);
    try {
      const result = await callRef.current(
        { sessionId, operation: 'patch', snapshot: data.snapshot },
        signal,
      );
      if (signal.aborted) return;
      if (
        result.operation !== 'patch' ||
        result.data.v !== 1 ||
        typeof result.data.patch !== 'string' ||
        !result.data.patch
      ) {
        setExportError(true);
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
    } catch {
      if (!signal.aborted) setExportError(true);
    } finally {
      if (downloadToken.current === token) downloadToken.current = null;
      if (!signal.aborted) setPending(false);
    }
  }
  return (
    <section
      aria-label="Session changes"
      className="min-w-0 space-y-3 text-sm text-foreground"
    >
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          onClick={() => setRefresh((n) => n + 1)}
        >
          Refresh
        </Button>
        <Button
          type="button"
          aria-disabled={downloadDisabled}
          className="aria-disabled:opacity-50"
          onClick={() => void download()}
        >
          Download patch
        </Button>
      </div>
      {error ? (
        <p role="alert">Session changes unavailable. Refresh to try again.</p>
      ) : (
        <>
          {exportError && (
            <p role="alert">Patch unavailable. Refresh to try again.</p>
          )}
          <p role="status" className="text-muted-foreground">
            {pending
              ? data
                ? 'Preparing patch…'
                : 'Loading changes…'
              : data?.files.length
                ? `Net changes since ${data.baseCommit.slice(0, 12)} · ${data.files.length} ${data.files.length === 1 ? 'file' : 'files'}`
                : 'No net changes'}
          </p>
        </>
      )}
      {!error && data && (
        <>
          {binary && <p>Patch unavailable for binary changes.</p>}
          <ul>
            {data.files.map(({ path, oldPath, status }) => (
              <li key={path} className="flex gap-2 py-1">
                <span className="shrink-0 text-muted-foreground">{status}</span>
                <code className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">
                  {oldPath && (
                    <>
                      <bdi>{oldPath}</bdi> →{' '}
                    </>
                  )}
                  <bdi>{path}</bdi>
                </code>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
