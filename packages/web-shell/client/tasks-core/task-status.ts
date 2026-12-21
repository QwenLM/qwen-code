/**
 * Shared, protocol-agnostic task status vocabulary for the Web Shell task
 * and sub-agent surfaces (Daemon and Managed). Presentation only: each
 * protocol keeps its own kind taxonomy, labels, permissions, and cancel
 * semantics.
 */

// Protocol aliases normalize onto the canonical display status; values
// outside the map (e.g. Managed `pending`, `waiting`, `degraded`,
// `recovery_blocked`) pass through unchanged.
const STATUS_ALIASES: Readonly<Record<string, string>> = {
  success: 'completed',
  error: 'failed',
  canceled: 'cancelled',
  in_progress: 'running',
};

export function normalizeTaskStatus(status: string): string {
  return Object.hasOwn(STATUS_ALIASES, status)
    ? STATUS_ALIASES[status]!
    : status;
}

export function isActiveTaskStatus(status: string): boolean {
  const normalized = normalizeTaskStatus(status);
  return (
    normalized === 'running' ||
    normalized === 'pausing' ||
    normalized === 'paused'
  );
}

export function isTerminalTaskStatus(status: string): boolean {
  const normalized = normalizeTaskStatus(status);
  return (
    normalized === 'completed' ||
    normalized === 'failed' ||
    normalized === 'cancelled'
  );
}
