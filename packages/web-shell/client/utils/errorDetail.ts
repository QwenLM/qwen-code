export function extractErrorDetail(error: unknown): string {
  if (error && typeof error === 'object') {
    const body = (error as { body?: unknown }).body;
    if (body && typeof body === 'object') {
      const data = (body as { data?: unknown }).data;
      if (data && typeof data === 'object') {
        const details = (data as { details?: unknown }).details;
        if (typeof details === 'string' && details) return details;
      }
      const bodyError = (body as { error?: unknown }).error;
      if (typeof bodyError === 'string' && bodyError) return bodyError;
    }
    if (error instanceof Error && error.message) return error.message;
  }
  return String(error);
}

export function formatError(error: unknown, fallback: string): string {
  const base =
    error instanceof Error && error.message.length > 0
      ? error.message
      : fallback;
  const requestId =
    error &&
    typeof error === 'object' &&
    'requestId' in error &&
    typeof (error as { requestId?: unknown }).requestId === 'string' &&
    (error as { requestId: string }).requestId.trim().length > 0
      ? (error as { requestId: string }).requestId.trim()
      : undefined;
  if (requestId && base.length > 0 && !base.includes(requestId)) {
    return `${base} · Request ID: ${requestId}`;
  }
  return base;
}

export function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && error.name === 'AbortError')
  );
}
