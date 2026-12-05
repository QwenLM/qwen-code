/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { getStartupContextLength } from '@qwen-code/qwen-code-core/core/environmentContext.js';
import { findApiHistoryPromptIndex } from '@qwen-code/qwen-code-core/services/session-api-history.js';

export function resolveRewindCutPoints(
  config: Config,
  promptIds: readonly string[],
): Map<string, number> {
  const cutPoints = new Map<string, number>();
  if (promptIds.length === 0) return cutPoints;
  const recorder = config.getChatRecordingService();
  const candidates = new Set(
    promptIds.filter((id) => !recorder || recorder.getRewindTurnIndex(id) >= 0),
  );
  if (candidates.size === 0) return cutPoints;
  const seen = new Set<string>();
  const snapshots = config.getFileHistoryService().getSnapshots();
  for (const { promptId } of snapshots) {
    if (seen.has(promptId)) candidates.delete(promptId);
    seen.add(promptId);
  }
  if (candidates.size === 0) return cutPoints;
  // Read once per listing. captureHistorySnapshot would overwrite the
  // boundary used by restoreHistory.
  const history = config.getLlmClient()!.getChat().getHistoryShallow();
  const start = getStartupContextLength(history, { includeCompressed: true });
  for (const id of candidates) {
    const index = findApiHistoryPromptIndex(history, id, start);
    if (index >= 0) cutPoints.set(id, index);
  }
  return cutPoints;
}

export function selectResolvableSnapshots<T extends { promptId: string }>(
  snapshots: readonly T[],
  sessionId: string,
  resolveCutPoints: (
    promptIds: readonly string[],
  ) => ReadonlyMap<string, number>,
): Array<{ s: T; idx: number }> {
  const prefix = sessionId + '########';
  const candidates = snapshots
    .map((s, idx) => ({ s, idx }))
    .filter(
      ({ s }) =>
        s.promptId.startsWith(prefix) &&
        /^\d+$/.test(s.promptId.slice(prefix.length)),
    );
  const cutPoints = resolveCutPoints(candidates.map(({ s }) => s.promptId));
  return candidates.filter(({ s }) => cutPoints.has(s.promptId));
}
