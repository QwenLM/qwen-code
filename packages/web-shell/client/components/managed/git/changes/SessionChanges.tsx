import { useLayoutEffect, useState } from 'react';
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

export function SessionChanges({ locator: { sessionId }, call }: Props) {
  const [data, setData] = useState<Changes>();
  const [error, setError] = useState(false);
  const [pending, setPending] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const [controller, setController] = useState<AbortController>();
  useLayoutEffect(() => {
    const request = new AbortController();
    const { signal } = request;
    setController(request);
    setData(undefined);
    setError(false);
    setPending(true);
    void call({ sessionId, operation: 'changes' }, signal)
      .then((result) => {
        if (signal.aborted) return;
        if (result.operation === 'changes') setData(result.data);
        else setError(true);
      })
      .catch(() => {
        if (!signal.aborted) setError(true);
      })
      .finally(() => {
        if (!signal.aborted) setPending(false);
      });
    return () => request.abort();
  }, [sessionId, call, refresh]);

  async function download() {
    if (!controller || !data || pending || error) return;
    const { signal } = controller;
    setPending(true);
    try {
      const result = await call(
        { sessionId, operation: 'patch', snapshot: data.snapshot },
        signal,
      );
      if (signal.aborted) return;
      if (result.operation !== 'patch' || !result.data.patch) {
        setError(true);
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
      if (!signal.aborted) setError(true);
    } finally {
      if (!signal.aborted) setPending(false);
    }
  }
  const binary = data?.files.some((file) => file.status === 'binary');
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
          disabled={pending || error || !data?.files.length || binary}
          onClick={() => void download()}
        >
          Download patch
        </Button>
      </div>
      {error ? (
        <p role="alert">Session changes unavailable. Refresh to try again.</p>
      ) : (
        <p role="status" className="text-muted-foreground">
          {pending
            ? data
              ? 'Preparing patch…'
              : 'Loading changes…'
            : data?.files.length
              ? `Net changes since ${data.baseCommit.slice(0, 12)} · ${data.files.length} ${data.files.length === 1 ? 'file' : 'files'}`
              : 'No net changes'}
        </p>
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
