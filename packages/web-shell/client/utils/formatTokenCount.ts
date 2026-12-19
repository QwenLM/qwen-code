/** Clamp a cached-token share to the display range 0–1. */
export function clampCacheReadRate(rate: number): number {
  return Math.max(0, Math.min(1, rate));
}

/** Integer percentage (0–100) for a cached-token share, clamped for display. */
export function cacheReadPercent(rate: number): number {
  return Math.round(clampCacheReadRate(rate) * 100);
}

/** Clamped percentage string, or a dash when no ratio is available. */
export function formatCacheReadRate(rate: number | null | undefined): string {
  return rate == null ? '—' : `${cacheReadPercent(rate)}%`;
}

export function formatTokenCount(count: number): string {
  if (count < 1000) return `${count}`;
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  return `${Math.floor(count / 1000)}k`;
}

/**
 * Context-usage token count — k/M with one decimal (e.g. `53.6k`, `1.0M`),
 * used by context cards and usage summaries. The composer tooltip shows
 * exact locale-grouped counts instead.
 */
export function formatContextTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1000) return `${(count / 1000).toFixed(1)}k`;
  return `${count}`;
}

/**
 * Token count in megatokens — always `M` with one decimal (e.g. `810.7M`,
 * `9382.8M`), the usage dashboard's convention where even billions read as M.
 * Sub-1M values render raw with locale grouping (e.g. `80`, `12,345`).
 */
export function formatMegaTokens(count: number): string {
  const n = Math.round(count);
  if (Math.abs(n) < 1_000_000) return n.toLocaleString();
  return `${(n / 1_000_000).toFixed(1)}M`;
}
