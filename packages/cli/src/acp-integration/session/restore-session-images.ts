/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, Part } from '@google/genai';
import {
  isSessionAttachmentReference,
  isSupportedImageMimeType,
  readHistoryAttachmentWithPath,
  sessionAttachmentContext,
  SESSION_ATTACHMENT_MAX_ITEM_BYTES,
} from '@qwen-code/acp-bridge/sessionAttachments';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { getMaxInlineMediaBytes } from '@qwen-code/qwen-code-core/core/inlineMediaLimit.js';
import { resolveCompactionTuning } from '@qwen-code/qwen-code-core/services/compactionInputSlimming.js';
import { replayMicrocompactionEdits } from '@qwen-code/qwen-code-core/services/microcompaction/microcompact.js';
import {
  getApiHistoryPromptId,
  markApiHistoryPrompt,
  takePendingSessionImages,
} from '@qwen-code/qwen-code-core/services/session-api-history.js';
import { historyAttachmentRoots } from '../../runtime/session-attachments-root.js';

// Bound disk reads and retained bytes even if users raise the request limits.
const MAX_RESTORE_BYTES = 64 * 1024 * 1024;
const MAX_RESTORE_READS = 64;

function unavailable(index: number): Part {
  return {
    text: `[Image attachment #${index + 1} not visible. Ask the user to re-upload it before describing it.]`,
  };
}

export async function restoreSessionImages(
  config: Config,
  history: Content[],
  transportSessionId: string,
): Promise<void> {
  const groups = takePendingSessionImages(history);
  if (!groups.length) return;
  const { primary, legacy } = historyAttachmentRoots(config);
  const sessionIds = [transportSessionId, config.getSessionId()];
  const { imagePayloadThreshold, maxRecentImages } = resolveCompactionTuning(
    config.getChatCompression(),
  );
  const count = groups.reduce(
    (total, group) => total + group.references.length,
    0,
  );
  let bytes = MAX_RESTORE_BYTES;
  let reads = MAX_RESTORE_READS;
  const maxItemBytes = Math.min(
    SESSION_ATTACHMENT_MAX_ITEM_BYTES,
    getMaxInlineMediaBytes(),
  );
  const restored = groups.map(() => ({
    contexts: [] as Part[],
    parts: [] as Part[],
  }));

  // Spend the budget newest first, but insert into the original turns in upload order.
  for (let i = groups.length - 1; i >= 0; i--) {
    const { references } = groups[i];
    const { contexts, parts } = restored[i];
    for (let j = references.length - 1; j >= 0; j--) {
      const ref = references[j];
      if (
        !isSessionAttachmentReference(ref) ||
        !isSupportedImageMimeType(ref.mimeType)
      ) {
        parts[j] = unavailable(j);
        continue;
      }
      if (reads <= 0 || ref.size > maxItemBytes || ref.size > bytes) {
        parts[j] = {
          text: `[Image attachment #${j + 1} omitted by size or history limits, not visible. Request the original before describing it.]`,
        };
        continue;
      }
      reads--;
      const file = await readHistoryAttachmentWithPath(
        primary,
        sessionIds,
        ref.attachmentId,
        legacy,
        ref.size,
      ).catch(() => undefined);
      bytes -= file?.data.length ?? 0;
      if (
        !file ||
        file.data.length !== ref.size ||
        file.mimeType !== ref.mimeType
      ) {
        parts[j] = unavailable(j);
        continue;
      }
      const text = sessionAttachmentContext(ref.attachmentId, file);
      if (!groups[i].content.parts?.some((part) => part.text === text)) {
        contexts.unshift({ text });
      }
      parts[j] = {
        inlineData: {
          mimeType: file.mimeType,
          data: file.data.toString('base64'),
        },
      };
    }
  }

  // Replay media edits only on the newly resolved parts. Tool results and
  // persisted inline parts were already processed by the history accumulator.
  const images: Content[] = [];
  for (const [index, group] of groups.entries()) {
    const entry = { role: 'user', parts: restored[index].parts };
    markApiHistoryPrompt(entry, getApiHistoryPromptId(group.content));
    images.push(entry);
    for (const edits of group.editsAfter) {
      replayMicrocompactionEdits(images, edits);
    }
  }
  // Identical images are distinguished by occurrence. Apply the count limit
  // only after replay so omitting an earlier copy cannot shift a later clear.
  let remaining = count >= imagePayloadThreshold ? maxRecentImages : count;
  for (let i = groups.length - 1; i >= 0; i--) {
    const { content, offset } = groups[i];
    const parts = images[i].parts ?? [];
    let omitted = false;
    for (let j = parts.length - 1; j >= 0; j--) {
      if (parts[j].inlineData) {
        if (remaining > 0) {
          remaining--;
        } else {
          parts[j] = {
            text: `[Image attachment #${j + 1} omitted by history limits.]`,
          };
          omitted = true;
        }
      } else if (parts[j] !== restored[i].parts[j]) {
        omitted = true;
      }
    }
    if (omitted) {
      parts.push({
        text: '[Cleared or omitted images are not visible. Re-read the original attachment before describing it.]',
      });
    }
    const existing = content.parts ?? [];
    content.parts = [
      ...existing.slice(0, offset),
      ...restored[i].contexts,
      ...parts,
      ...existing.slice(offset),
    ];
  }
}
