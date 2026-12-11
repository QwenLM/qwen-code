export function formatUptime(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (days > 0) return `${days}d ${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

export function formatDurationMs(ms: number): string {
  ms = Math.max(0, ms); // clamp clock-skew negatives to a "0ms" contract
  if (ms >= 60_000) return formatUptime(ms);
  if (ms >= 1000) return `${(ms / 1000).toFixed(ms % 1000 === 0 ? 0 : 1)}s`;
  return `${ms}ms`;
}

export function formatBytes(bytes: number): string {
  // Adaptive unit: sub-MB windows (idle-pipe keep-alive traffic) would read a
  // misleading "0.0 MB", so drop to KB/B and show a nonzero value. RSS/heap are
  // always ≥ 1 MB, so those charts stay in MB/GB unchanged.
  const kb = bytes / 1024;
  if (kb < 1) return `${Math.round(bytes)} B`;
  const mb = kb / 1024;
  if (mb < 1) return `${kb.toFixed(kb < 10 ? 1 : 0)} KB`;
  return mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${mb.toFixed(1)} MB`;
}

// Compact counts for chart peaks/current values: thousands collapse to "12.3k"
// so token burn and request counts stay legible in the narrow legend.
export function formatCount(value: number): string {
  const n = Math.round(value);
  if (n >= 10_000) {
    return `${(n / 1000).toFixed(n % 1000 === 0 ? 0 : 1)}k`;
  }
  return n.toLocaleString();
}

// Takes an already-scaled 0-100 percentage (chart cpuPercent), unlike
// daemon-disk-copy's formatPercent which scales a 0-1 ratio.
export function formatPercentValue(value: number): string {
  return `${value.toFixed(value >= 100 || value === 0 ? 0 : 1)}%`;
}
