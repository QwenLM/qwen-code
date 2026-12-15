/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Legacy trailing recommendation markers that models append to option labels.
 * One marker per match keeps the scan linear: a nested quantifier over the
 * leading whitespace backtracks quadratically on long non-matching labels.
 */
const TRAILING_RECOMMENDED_MARKER_RE =
  /[（(]\s*(?:recommended|推荐|推薦|推奨|おすすめ|empfohlen|recommandé|рекомендуется|موصى به|recomanat|recomendado)\s*[）)][\s.。!！?？,，、;；:：]*$/iu;

const MAX_TRAILING_RECOMMENDED_MARKERS = 8;

/** Drops legacy trailing markers from a display copy; the raw label stays intact. */
export function stripTrailingRecommendedMarkers(label: string): string {
  let stripped = label.trim();
  for (let i = 0; i < MAX_TRAILING_RECOMMENDED_MARKERS; i++) {
    const next = stripped.replace(TRAILING_RECOMMENDED_MARKER_RE, '');
    if (next === stripped) break;
    stripped = next.trim();
  }
  return stripped;
}

/**
 * Renders a channel's fixed recommendation marker. Channels are not localized
 * yet, so each passes its own suffix; a marker-only label keeps the marker
 * rather than collapsing to an empty string.
 */
export function formatChannelRecommendedLabel(
  label: string,
  recommended: boolean | undefined,
  marker: string,
  separator: string,
): string {
  if (recommended !== true) return label;
  const stripped = stripTrailingRecommendedMarkers(label);
  return stripped ? `${stripped}${separator}${marker}` : marker;
}
