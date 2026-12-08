/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PermissionRequest } from '../adapters/types.js';
import { isAskUserQuestionToolName } from '../constants/toolNames.js';

/**
 * True when a pending permission is an AskUserQuestion prompt (it carries a
 * `questions` array, and either no tool name or the AskUserQuestion tool name)
 * rather than a normal tool-call approval. Shared by the single-session App and
 * the split-view ChatPane so the two never drift.
 */
export function isAskUserPermission(
  request: Pick<PermissionRequest, 'rawInput' | 'toolName'> | null,
): boolean {
  if (
    !request?.rawInput?.questions ||
    !Array.isArray(request.rawInput.questions)
  ) {
    return false;
  }
  if (!request.toolName) return true;
  return isAskUserQuestionToolName(request.toolName);
}

// Mirrors the card's stripper so the snapshot and the badge agree. One marker
// per match keeps the scan linear on long labels.
const TRAILING_RECOMMENDED_MARKER_RE =
  /[（(]\s*(?:recommended|推荐|推薦|推奨|おすすめ|empfohlen|recommandé|рекомендуется|موصى به|recomanat|recomendado)\s*[）)][\s.。!！?？,，、;；:：]*$/iu;

function stripTrailingRecommendedMarkers(label: string): string {
  let stripped = label.trim();
  for (let i = 0; i < 8; i++) {
    const next = stripped.replace(TRAILING_RECOMMENDED_MARKER_RE, '');
    if (next === stripped) break;
    stripped = next.trim();
  }
  return stripped;
}

/**
 * Language-neutral snapshot of a pending AskUserQuestion payload — numbered
 * questions with their option labels and descriptions — for embedding in the
 * side-task details prompt. Malformed entries are skipped rather than throwing:
 * the payload crosses the daemon wire and is not schema-validated here.
 */
export function formatAskUserQuestions(
  rawInput: Record<string, unknown> | undefined,
): string {
  const questions = Array.isArray(rawInput?.questions)
    ? rawInput.questions
    : [];
  const parts: string[] = [];
  for (const entry of questions) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { question, options, multiSelect } = entry as {
      question?: unknown;
      options?: unknown;
      multiSelect?: unknown;
    };
    if (typeof question !== 'string' || !question.trim()) continue;
    // Selection semantics matter to the explanation (options may combine);
    // the marker keeps the snapshot self-contained without prose.
    const lines = [
      `[${parts.length + 1}] ${question.trim()}${multiSelect === true ? ' [multiSelect]' : ''}`,
    ];
    if (Array.isArray(options)) {
      for (const option of options) {
        if (typeof option !== 'object' || option === null) continue;
        const { label, description, recommended } = option as {
          label?: unknown;
          description?: unknown;
          recommended?: unknown;
        };
        if (typeof label !== 'string' || !label.trim()) continue;
        const isRecommended = recommended === true;
        const recommendedTag = isRecommended ? ' [recommended]' : '';
        // The card strips legacy markers before showing its own badge; the
        // snapshot must not carry both, or the side task sees it twice.
        const display = isRecommended
          ? stripTrailingRecommendedMarkers(label) || label.trim()
          : label.trim();
        lines.push(
          typeof description === 'string' && description.trim()
            ? `- ${display}${recommendedTag}: ${description.trim()}`
            : `- ${display}${recommendedTag}`,
        );
      }
    }
    parts.push(lines.join('\n'));
  }
  return parts.join('\n\n');
}
